const { exec } = require('child_process');
const path = require('path');
const userStore = require('./user-store');
const spotifyApi = require('./spotify-api');

const PS_SCRIPT = path.join(__dirname, '..', 'scripts', 'get-media.ps1');

class MediaDetector {
  constructor() {
    this.coverCache = new Map();
    this.userMediaMap = new Map(); // userId -> lastMedia
    this.userListeners = new Map(); // userId -> Set<callback>
    this.activeUsers = new Map(); // userId -> lastActivityTimestamp
    this.viewers = new Map(); // userId -> nº de conexões WebSocket abertas (overlay no OBS / painel)
    this.timer = null;
    this.isQuerying = false;

    // Estado da Demo
    this.demoTrackIndex = 0;
    this.demoTracks = [
      {
        title: "Venus As A Boy",
        artist: "Björk",
        album: "Debut",
        coverUrl: "https://is1-ssl.mzstatic.com/image/thumb/Music116/v4/58/30/6e/58306e6c-deba-df87-423b-07c0a5fca918/075596146869.jpg/600x600bb.jpg",
        isPlaying: true,
        position: 124,
        duration: 283,
        source: "demo"
      },
      {
        title: "Blinding Lights",
        artist: "The Weeknd",
        album: "After Hours",
        coverUrl: "https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/36/53/b7/3653b7c8-2b59-994c-cb14-63a233636f86/19UMGIM86146.rgb.jpg/600x600bb.jpg",
        isPlaying: true,
        position: 72,
        duration: 200,
        source: "demo"
      },
      {
        title: "Bohemian Rhapsody - 2011 Mix / Live at Wembley Stadium Edition",
        artist: "Queen",
        album: "A Night at the Opera",
        coverUrl: "https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/dd/57/42/dd574213-9a3b-28f0-15cb-5e60840c9535/00602527718042.rgb.jpg/600x600bb.jpg",
        isPlaying: true,
        position: 180,
        duration: 354,
        source: "demo"
      }
    ];

    // Por padrão o usuário 'default' está sempre ativo
    this.touchUser('default');
  }

  // Compatibilidade com código legado
  get lastMedia() {
    return this.getUserMedia('default');
  }

  onUpdate(callback) {
    this.onUserUpdate('default', callback);
  }

  touchUser(userId) {
    const id = String(userId || 'default').trim();
    this.activeUsers.set(id, Date.now());
  }

  // Overlays conectados mantêm o usuário ativo enquanto a conexão existir
  addViewer(userId) {
    const id = String(userId || 'default').trim();
    this.viewers.set(id, (this.viewers.get(id) || 0) + 1);
    this.touchUser(id);
  }

  removeViewer(userId) {
    const id = String(userId || 'default').trim();
    const count = (this.viewers.get(id) || 0) - 1;
    if (count > 0) this.viewers.set(id, count);
    else this.viewers.delete(id);
    this.touchUser(id);
  }

  getUserMedia(userId) {
    const id = String(userId || 'default').trim();
    return this.userMediaMap.get(id) || { isPlaying: false, title: '', artist: '' };
  }

  onUserUpdate(userId, callback) {
    const id = String(userId || 'default').trim();
    if (!this.userListeners.has(id)) {
      this.userListeners.set(id, new Set());
    }
    this.userListeners.get(id).add(callback);
    this.touchUser(id);

    return () => {
      const set = this.userListeners.get(id);
      if (set) set.delete(callback);
    };
  }

  onBroadcast(callback) {
    this.onBroadcastCallback = callback;
  }

  broadcastToUser(userId, mediaData) {
    const id = String(userId || 'default').trim();
    this.userMediaMap.set(id, mediaData);

    const listeners = this.userListeners.get(id);
    if (listeners) {
      listeners.forEach(cb => {
        try { cb(mediaData); } catch (e) {}
      });
    }

    if (this.onBroadcastCallback) {
      try { this.onBroadcastCallback(id, mediaData); } catch (e) {}
    }
  }

  start() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 1500);
    this.tick();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  nextDemoTrack(userId = 'default') {
    this.demoTrackIndex = (this.demoTrackIndex + 1) % this.demoTracks.length;
    const track = this.demoTracks[this.demoTrackIndex];
    this.broadcastToUser(userId, track);
    return track;
  }

  async tick() {
    if (this.isQuerying) return;
    this.isQuerying = true;

    try {
      const now = Date.now();
      for (const [uid, lastSeen] of this.activeUsers.entries()) {
        if (uid !== 'default' && (now - lastSeen > 120000)) {
          const listeners = this.userListeners.get(uid);
          const hasViewers = (this.viewers.get(uid) || 0) > 0;
          if (!hasViewers && (!listeners || listeners.size === 0)) {
            this.activeUsers.delete(uid);
          }
        }
      }

      if (this.activeUsers.size === 0) {
        this.touchUser('default');
      }

      const activeIds = Array.from(this.activeUsers.keys());
      await Promise.all(activeIds.map(uid => this.checkUser(uid)));
    } catch (err) {
      console.error('Erro no ciclo de detecção:', err.message);
    } finally {
      this.isQuerying = false;
    }
  }

  async checkUser(userId) {
    const id = String(userId || 'default').trim();
    try {
      const user = await userStore.getUser(id);
      const last = this.userMediaMap.get(id);
      let mediaData = null;

      // 1. Spotify oficial conectado via OAuth
      if (user && user.spotify && user.spotify.refreshToken) {
        mediaData = await spotifyApi.getCurrentlyPlayingForUser(user);

        if (mediaData === null && process.platform !== 'win32') {
          // Erro temporário (rede, rate limit, token): mantém o último estado em vez de piscar
          if (last && last.title) this.broadcastToUser(id, last);
          return;
        }

        if (mediaData && !mediaData.title) {
          // Nada tocando no Spotify: mantém a última faixa como pausada
          if (last && last.title && last.source === 'spotify_api') {
            this.broadcastToUser(id, { ...last, isPlaying: false });
            return;
          }
          // Em Windows ainda dá para tentar a detecção local abaixo
          if (process.platform !== 'win32') {
            this.broadcastToUser(id, { isPlaying: false, title: '', artist: '', source: 'spotify_api' });
            return;
          }
        }
      }

      // 2. Modo Demo explícito
      if ((!mediaData || !mediaData.title) && user && user.config && user.config.detectionMode === 'demo') {
        mediaData = { ...this.demoTracks[this.demoTrackIndex] };
      }

      // 3. Detecção local nativa do Windows (quando o servidor roda no próprio PC)
      if (!mediaData || !mediaData.title) {
        if (process.platform === 'win32') {
          mediaData = await this.queryLocalMedia();
        } else if (!user || !user.spotify) {
          // Servidor na nuvem sem Spotify conectado: mostra a demo para pré-visualização
          mediaData = { ...this.demoTracks[this.demoTrackIndex] };
        }
      }

      if (mediaData && mediaData.title) {
        this.broadcastToUser(id, mediaData);
      } else if (last && last.title) {
        this.broadcastToUser(id, { ...last, isPlaying: false });
      }
    } catch (e) {
      console.error(`Erro ao checar usuário ${id}:`, e.message);
    }
  }

  // Para o modo serverless (Vercel): consulta sob demanda, no máximo 1x a cada `minIntervalMs` por usuário
  async checkUserThrottled(userId, minIntervalMs = 1500) {
    const id = String(userId || 'default').trim();
    if (!this.lastCheckAt) this.lastCheckAt = new Map();
    if (!this.pendingChecks) this.pendingChecks = new Map();

    if (this.pendingChecks.has(id)) return this.pendingChecks.get(id);
    if (Date.now() - (this.lastCheckAt.get(id) || 0) < minIntervalMs) return;

    const p = this.checkUser(id).finally(() => {
      this.lastCheckAt.set(id, Date.now());
      this.pendingChecks.delete(id);
    });
    this.pendingChecks.set(id, p);
    return p;
  }

  async queryLocalMedia() {
    return new Promise((resolve) => {
      const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -File "${PS_SCRIPT}"`;
      exec(cmd, { encoding: 'utf8', timeout: 3500 }, async (error, stdout) => {
        if (error || !stdout) {
          return resolve(null);
        }

        try {
          const trimmed = stdout.trim();
          if (!trimmed.startsWith('{')) {
            return resolve(null);
          }
          const raw = JSON.parse(trimmed);

          if (raw.Status === 'NoSession' || raw.Status === 'NoManager' || !raw.Title) {
            return resolve(null);
          }

          const isPlaying = raw.Status.toLowerCase().includes('playing');
          const cacheKey = `${raw.Artist} - ${raw.Title}`.toLowerCase();

          let coverUrl = this.coverCache.get(cacheKey);
          if (!coverUrl) {
            // 1. Tenta obter capa HD (600x600) via iTunes ou Deezer
            const hdCover = await this.fetchCoverArt(raw.Artist, raw.Title, raw.Album);
            
            // 2. Fallback garantido: Capa nativa extraída do próprio Spotify via Windows SMTC
            coverUrl = hdCover || raw.CoverUrl || null;
            if (coverUrl) {
              this.coverCache.set(cacheKey, coverUrl);
            }
          }

          resolve({
            title: raw.Title,
            artist: raw.Artist || 'Desconhecido',
            album: raw.Album || '',
            coverUrl: coverUrl || raw.CoverUrl || 'https://raw.githubusercontent.com/feathericons/feather/master/icons/music.svg',
            isPlaying: isPlaying,
            position: raw.Position || 0,
            duration: raw.Duration || 0,
            source: 'local'
          });
        } catch (e) {
          resolve(null);
        }
      });
    });
  }

  cleanQuery(text) {
    if (!text) return '';
    return text
      .replace(/\s*[\(\[](feat|ft|with|remaster|remastered|live|deluxe|version|mono|stereo|anniversary|radio edit|original mix)[\.\s\w\d]*[\)\]]/gi, '')
      .replace(/ - [^:]*(remaster|remastered|live|deluxe|version|mono|stereo).*/gi, '')
      .trim();
  }

  async fetchCoverArt(artist, title, album) {
    const cleanT = this.cleanQuery(title);
    const searchTerms = [
      `${artist} ${cleanT}`,
      album ? `${artist} ${album}` : null
    ].filter(Boolean);

    for (const term of searchTerms) {
      try {
        const q = encodeURIComponent(term);
        const res = await fetch(`https://itunes.apple.com/search?term=${q}&media=music&entity=song&limit=1`, {
          signal: AbortSignal.timeout(1200)
        });
        if (res.ok) {
          const data = await res.json();
          if (data.results && data.results.length > 0 && data.results[0].artworkUrl100) {
            return data.results[0].artworkUrl100.replace('100x100bb', '600x600bb');
          }
        }
      } catch (e) {}

      try {
        const q = encodeURIComponent(term);
        const res = await fetch(`https://api.deezer.com/search?q=${q}&limit=1`, {
          signal: AbortSignal.timeout(1200)
        });
        if (res.ok) {
          const data = await res.json();
          if (data.data && data.data.length > 0 && data.data[0].album) {
            return data.data[0].album.cover_xl || data.data[0].album.cover_big || data.data[0].album.cover_medium;
          }
        }
      } catch (e) {}
    }

    return null;
  }
}

module.exports = new MediaDetector();
