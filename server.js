require('dotenv').config();
const http = require('http');
const WebSocket = require('ws');

const { createApp } = require('./src/app');
const userStore = require('./src/user-store');
const detector = require('./src/detector');
const spotifyApi = require('./src/spotify-api');
const restoreKey = require('./src/restore-key');
const { backend } = require('./src/storage');

// Servidor tradicional (modo local no Windows via start.bat, Koyeb, Render, Railway, VPS).
// Na Vercel quem roda é api/index.js, sem WebSocket.
const port = process.env.PORT || 3000;

const userRooms = new Map(); // userId -> Set<WebSocket>

function broadcastToUser(userId, msg) {
  const id = String(userId || 'default').trim();
  const room = userRooms.get(id);
  if (!room || room.size === 0) return;

  const json = JSON.stringify(msg);
  room.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(json); } catch (e) {}
    }
  });
}

function safeSend(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(msg)); } catch (e) {}
  }
}

const app = createApp({
  serverless: false,
  onConfigChange: (userId, config) => broadcastToUser(userId, { type: 'config', data: config })
});

// Criar servidor HTTP e WebSocket Multi-Usuário (Rooms)
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });
wss.on('error', () => {}); // erros de listen são tratados em server.on('error')

wss.on('connection', async (ws, req) => {
  let userId = 'default';
  let k = null;
  try {
    const parsed = new URL(req.url, 'http://localhost');
    userId = parsed.searchParams.get('userId') || parsed.searchParams.get('id') || parsed.searchParams.get('u') || 'default';
    k = parsed.searchParams.get('k');
  } catch (e) {}

  userId = String(userId).trim();

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});

  // Adicionar à sala do usuário (mantém a detecção ativa enquanto o overlay estiver aberto)
  if (!userRooms.has(userId)) {
    userRooms.set(userId, new Set());
  }
  userRooms.get(userId).add(ws);
  detector.addViewer(userId);

  ws.on('message', async (message) => {
    ws.isAlive = true;
    try {
      const parsed = JSON.parse(message);
      detector.touchUser(userId);

      if (parsed.type === 'update_config') {
        const updated = await userStore.saveUserConfig(userId, parsed.data);
        broadcastToUser(userId, { type: 'config', data: updated });
      } else if (parsed.type === 'ping') {
        safeSend(ws, { type: 'pong' });
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    const room = userRooms.get(userId);
    if (room) {
      room.delete(ws);
      if (room.size === 0) userRooms.delete(userId);
    }
    detector.removeViewer(userId);
  });

  try {
    if (k) {
      const data = restoreKey.read(String(k));
      if (data) await userStore.restoreSpotifyFromKey(userId, data);
    }

    // Enviar estado inicial imediatamente na conexão
    safeSend(ws, { type: 'config', data: await userStore.getUserConfig(userId) });

    let initialMedia = detector.getUserMedia(userId);
    if (!initialMedia || !initialMedia.title) {
      await detector.checkUser(userId);
      initialMedia = detector.getUserMedia(userId);
    }

    if (initialMedia && initialMedia.title) {
      safeSend(ws, { type: 'media', data: initialMedia });
    }
  } catch (e) {
    console.error('Erro ao iniciar conexão WS:', e.message);
  }
});

// Heartbeat: derruba conexões mortas (o overlay reconecta sozinho)
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

// Transmissão direta em tempo real: qualquer atualização no detector é enviada imediatamente para o WebSocket do usuário
detector.onBroadcast((userId, mediaData) => {
  broadcastToUser(userId, { type: 'media', data: mediaData });
});

process.on('unhandledRejection', (err) => {
  console.error('Promise rejeitada sem tratamento:', err && err.message ? err.message : err);
});

// Iniciar detector e servidor
detector.start();

function openBrowser(url) {
  if (process.env.OPEN_BROWSER !== '1' || process.platform !== 'win32') return;
  require('child_process').exec(`cmd /c start "" "${url}"`, () => {});
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nA porta ${port} já está em uso. O overlay provavelmente já está rodando em outra janela.`);
    console.error(`Feche a outra janela ou abra http://localhost:${port}/ no navegador.\n`);
    openBrowser(`http://localhost:${port}/`);
    setTimeout(() => process.exit(2), 500); // start.bat não tenta reiniciar
    return;
  }
  console.error('Erro no servidor:', err.message);
  process.exit(1);
});

server.listen(port, () => {
  console.log(`=======================================================`);
  console.log(`🎶 SPOTIFY OVERLAY (WHALE OBS) INICIADO COM SUCESSO!`);
  console.log(`🖥️  Painel: http://localhost:${port}/`);
  console.log(`📺 Overlay OBS: http://localhost:${port}/overlay`);
  console.log(`🪟 Detecção local do Windows: ${process.platform === 'win32' ? 'ATIVA (não precisa de login)' : 'indisponível neste sistema'}`);
  console.log(`🔑 Spotify OAuth Configurado: ${spotifyApi.isConfigured() ? 'SIM' : 'NÃO (opcional, defina no .env)'}`);
  console.log(`♻️  Restauração pela URL do OBS: ${restoreKey.isEnabled() ? 'ATIVA' : 'desativada (defina TOKEN_SECRET)'}`);
  console.log(`💾 Armazenamento: ${backend.kind === 'redis' ? 'Redis (Upstash)' : 'arquivos locais'}`);
  console.log(`=======================================================`);
  openBrowser(`http://localhost:${port}/`);
});
