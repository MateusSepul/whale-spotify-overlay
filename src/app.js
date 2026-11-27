const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const userStore = require('./user-store');
const detector = require('./detector');
const spotifyApi = require('./spotify-api');
const restoreKey = require('./restore-key');
const { backend } = require('./storage');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VIS_DIR = path.join(PUBLIC_DIR, 'visualizations');
const ALLOWED_UPLOAD_EXTS = ['.mp4', '.webm', '.gif', '.mov', '.ogv'];
const LISTED_EXTS = [...ALLOWED_UPLOAD_EXTS, '.png', '.jpg', '.jpeg'];

// Cria o app Express usado tanto no servidor tradicional (server.js: modo local, Koyeb, Render...)
// quanto na Vercel (api/index.js). No modo serverless não existe WebSocket nem loop em segundo plano:
// o overlay consulta /api/media periodicamente e a detecção acontece sob demanda.
function createApp({ serverless = false, onConfigChange = () => {} } = {}) {
  const app = express();

  // Railway / Render / Koyeb / Vercel ficam atrás de proxy HTTPS: necessário para req.protocol = https
  app.set('trust proxy', true);

  // Na Vercel o corpo pode já vir interpretado; nos outros casos usa o express.json()
  const jsonParser = express.json({ limit: '1mb' });
  app.use((req, res, next) => {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return next();
    jsonParser(req, res, next);
  });

  app.get('/healthz', (req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

  // Informa ao overlay/painel como receber atualizações
  app.get('/api/runtime', (req, res) => {
    res.json({
      realtime: !serverless,
      pollIntervalMs: serverless ? 2500 : 3000,
      configPollIntervalMs: serverless ? 10000 : 0,
      uploads: !serverless,
      storage: backend.kind,
      localDetection: process.platform === 'win32'
    });
  });

  app.use(express.static(PUBLIC_DIR));

  // Upload de vídeos/GIFs (somente com disco gravável)
  let upload = null;
  if (!serverless) {
    try {
      fs.mkdirSync(VIS_DIR, { recursive: true });
    } catch (e) {}

    upload = multer({
      storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, VIS_DIR),
        filename: (req, file, cb) => {
          const ext = path.extname(file.originalname).toLowerCase();
          const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_\-\.]/g, '_');
          cb(null, `${base}${ext}`);
        }
      }),
      limits: { fileSize: 200 * 1024 * 1024 }, // 200 MB
      fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ALLOWED_UPLOAD_EXTS.includes(ext)) return cb(null, true);
        cb(new Error(`Tipo de arquivo não suportado: ${ext}. Use: ${ALLOWED_UPLOAD_EXTS.join(', ')}`));
      }
    });
  }

  function resolveUserId(req) {
    return String(
      (req.query && (req.query.userId || req.query.id || req.query.u)) ||
      (req.body && (req.body.userId || req.body.id)) ||
      'default'
    ).trim();
  }

  // Se o overlay mandar a chave ?k= e o servidor tiver perdido os dados, reconecta o Spotify
  async function restoreFromRequest(userId, k) {
    if (!k) return;
    const data = restoreKey.read(String(k));
    if (data) await userStore.restoreSpotifyFromKey(userId, data);
  }

  function getBaseUrl(req) {
    const fixed = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL ||
      (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
    if (fixed) return fixed.replace(/\/$/, '');
    return `${req.protocol}://${req.get('host')}`;
  }

  // Rota do Overlay para o OBS
  app.get('/overlay', (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'overlay.html'));
  });

  // APIs REST Multi-Usuário
  app.get('/api/me', async (req, res) => {
    const userId = resolveUserId(req);
    const user = await userStore.getUser(userId, { fresh: true });
    res.json({
      userId: user.id,
      config: user.config,
      configTouched: Boolean(user.configTouched),
      overlayKey: restoreKey.create(user),
      spotify: user.spotify ? {
        id: user.spotify.id,
        displayName: user.spotify.displayName,
        avatar: user.spotify.avatar,
        product: user.spotify.product
      } : null,
      isSpotifyConfigured: spotifyApi.isConfigured()
    });
  });

  app.get('/api/config', async (req, res) => {
    const userId = resolveUserId(req);
    await restoreFromRequest(userId, req.query.k);
    res.set('Cache-Control', 'no-store');
    res.json(await userStore.getUserConfig(userId, { fresh: true }));
  });

  app.post('/api/config', async (req, res) => {
    const userId = resolveUserId(req);
    const patch = { ...(req.body || {}) };
    delete patch.userId;
    delete patch.id;

    const updated = await userStore.saveUserConfig(userId, patch);
    onConfigChange(userId, updated);
    res.json({ success: true, config: updated });
  });

  app.get('/api/media', async (req, res) => {
    const userId = resolveUserId(req);
    await restoreFromRequest(userId, req.query.k);
    detector.touchUser(userId);

    if (serverless) {
      await detector.checkUserThrottled(userId);
    } else {
      const current = detector.getUserMedia(userId);
      if (!current || !current.title) await detector.checkUser(userId);
    }

    res.set('Cache-Control', 'no-store');
    res.json(detector.getUserMedia(userId) || { isPlaying: false, title: '', artist: '' });
  });

  app.post('/api/demo/next', (req, res) => {
    const userId = resolveUserId(req);
    const track = detector.nextDemoTrack(userId);
    res.json({ success: true, track });
  });

  app.get('/api/visualizations', (req, res) => {
    try {
      const files = fs.readdirSync(VIS_DIR).filter(f => LISTED_EXTS.includes(path.extname(f).toLowerCase()));
      res.json({ files });
    } catch (err) {
      res.json({ files: [] });
    }
  });

  const uploadsUnavailable = (req, res) => res.status(501).json({
    error: 'Upload indisponível nesta hospedagem (Vercel não tem disco gravável). Use o modo local (start.bat) para enviar vídeos/GIFs.'
  });

  if (upload) {
    app.post('/api/visualizations/upload', upload.single('file'), (req, res) => {
      if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado.' });
      res.json({ success: true, filename: req.file.filename });
    });

    app.delete('/api/visualizations/:filename', (req, res) => {
      const filePath = path.join(VIS_DIR, path.basename(req.params.filename));
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          res.json({ success: true });
        } else {
          res.status(404).json({ error: 'Arquivo não encontrado.' });
        }
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });
  } else {
    app.post('/api/visualizations/upload', uploadsUnavailable);
    app.delete('/api/visualizations/:filename', uploadsUnavailable);
  }

  // Spotify OAuth Oficial Centralizado
  app.get('/auth/spotify/login', (req, res) => {
    if (!spotifyApi.isConfigured()) {
      return res.redirect('/?error=spotify_not_configured');
    }

    const userId = resolveUserId(req);
    const redirectUri = `${getBaseUrl(req)}/auth/spotify/callback`;
    res.redirect(spotifyApi.getAuthUrl(redirectUri, userId));
  });

  app.get('/auth/spotify/callback', async (req, res) => {
    const code = req.query.code;
    const stateUserId = req.query.state || 'default';

    if (!code) {
      return res.redirect('/?error=missing_code');
    }

    const redirectUri = `${getBaseUrl(req)}/auth/spotify/callback`;

    try {
      const tokens = await spotifyApi.exchangeCodeForTokens(code, redirectUri);
      const profile = await spotifyApi.getUserProfile(tokens.access_token);
      const user = await userStore.createOrUpdateFromSpotify(profile, tokens, stateUserId);

      detector.touchUser(user.id);
      onConfigChange(user.id, user.config);

      res.redirect(`/?user=${encodeURIComponent(user.id)}&spotify=connected`);
    } catch (err) {
      console.error('Erro no callback Spotify:', err.message);
      res.redirect(`/?error=${encodeURIComponent(err.message)}`);
    }
  });

  app.post('/auth/spotify/disconnect', async (req, res) => {
    const userId = resolveUserId(req);
    const updatedUser = await userStore.disconnectSpotify(userId);
    onConfigChange(userId, updatedUser.config);
    res.json({ success: true });
  });

  // Rotas de compatibilidade com versões antigas
  app.get('/api/spotify/login', (req, res) => res.redirect('/auth/spotify/login'));
  app.get('/callback', (req, res) => {
    const query = new URLSearchParams(req.query).toString();
    res.redirect(`/auth/spotify/callback?${query}`);
  });

  // Erros: responde JSON em vez de derrubar o processo
  app.use((err, req, res, next) => {
    console.error('Erro na requisição', req.method, req.path, '-', err && err.message ? err.message : err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: err && err.message ? err.message : 'Erro interno' });
  });

  return app;
}

module.exports = { createApp };
