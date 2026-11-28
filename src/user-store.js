const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { backend } = require('./storage');

const DEFAULT_CONFIG = {
  theme: 'glass',
  useDynamicColor: true,
  accentColor: '#1DB954',
  bgColor: '#111217',
  bgOpacity: 85,
  textColor: '#FFFFFF',
  secondaryTextColor: '#A0A5B5',
  glowIntensity: 60,
  blurAmount: 16,
  borderRadius: 18,
  scale: 100,

  fontFamily: 'Outfit',
  titleSize: 17,
  artistSize: 13,
  fontWeight: '600',

  showCover: true,
  coverShape: 'rounded',
  showProgress: true,
  showTime: true,
  showEqualizer: true,
  showPlatformBadge: true,
  textMarquee: true,

  hideWhenPaused: false,
  hideDelay: 5,
  animationStyle: 'slide',
  vinylSpeed: 'normal',
  vinylFullCover: true,
  discNameDuration: 6, // Disco Giratório: segundos que o nome fica visível após trocar de música
  enableTransitions: true,

  progressAnimStyle: 'shimmer',
  progressHeadEffect: 'glow_orb',
  progressAnimSpeed: 2.0,
  progressBarHeight: 5,
  progressBarRadius: 6,
  progressGlow: 65,
  progressTrackStyle: 'glass',
  progressTimeStyle: 'glow',
  progressFillColorType: 'accent',
  progressCustomColor: '#1DB954',
  progressCustomGradientEnd: '#00d2ff',

  bgVisualization: 'none',
  bgVisOpacity: 70,
  bgVisSpeed: 'normal',
  bgVisScope: 'card',
  bgVisCustomFile: '',

  detectionMode: 'api' // Padrão para Web é Spotify API oficial
};

// Em Redis (vários servidores/instâncias) o cache local expira rápido para ver mudanças de outras instâncias
const CACHE_TTL = backend.kind === 'redis' ? 30000 : Infinity;

function normalizeId(userId) {
  return String(userId || 'default').trim() || 'default';
}

function newUser(id) {
  return {
    id,
    config: { ...DEFAULT_CONFIG },
    spotify: null,
    createdAt: Date.now()
  };
}

class UserStore {
  constructor() {
    this.cache = new Map(); // id -> { user, at }
    this.ready = this.ensureDefaultUser().catch(() => {});
  }

  async ensureDefaultUser() {
    if (backend.kind !== 'file') return;
    if (await backend.getUser('default')) return;

    // Migrar do config.json antigo se existir
    const oldConfigPath = path.join(__dirname, '..', 'data', 'config.json');
    const user = newUser('default');
    if (fs.existsSync(oldConfigPath)) {
      try {
        user.config = { ...user.config, ...JSON.parse(fs.readFileSync(oldConfigPath, 'utf8')) };
      } catch (e) {}
    }
    await this.writeUser(user);
  }

  remember(user) {
    this.cache.set(user.id, { user, at: Date.now() });
    return user;
  }

  // Retorna o usuário (cria um em memória se ainda não existir; só é salvo quando algo muda)
  async getUser(userId, { fresh = false } = {}) {
    const id = normalizeId(userId);
    const cached = this.cache.get(id);
    if (!fresh && cached && Date.now() - cached.at < CACHE_TTL) {
      return cached.user;
    }

    let stored = null;
    try {
      stored = await backend.getUser(id);
    } catch (e) {
      // Falha temporária do Redis: usa o que tiver em cache
      if (cached) return cached.user;
    }

    const user = stored || (cached ? cached.user : newUser(id));
    user.id = id;
    user.config = { ...DEFAULT_CONFIG, ...(user.config || {}) };
    return this.remember(user);
  }

  async writeUser(user) {
    user.updatedAt = Date.now();
    this.remember(user);
    await backend.setUser(user.id, user);
    return user;
  }

  // Lê a versão mais recente, aplica a alteração e salva (evita sobrescrever mudanças de outra instância)
  async updateUser(userId, mutator) {
    const user = await this.getUser(userId, { fresh: true });
    await mutator(user);
    return this.writeUser(user);
  }

  async getUserConfig(userId, opts) {
    const user = await this.getUser(userId, opts);
    return user.config;
  }

  async saveUserConfig(userId, patch) {
    const user = await this.updateUser(userId, (u) => {
      u.config = { ...u.config, ...patch };
      u.configTouched = true;
    });
    return user.config;
  }

  async saveSpotifyTokens(userId, tokens) {
    return this.updateUser(userId, (u) => {
      if (!u.spotify) return;
      Object.assign(u.spotify, tokens);
    });
  }

  async findUserBySpotifyId(spotifyId) {
    if (!spotifyId) return null;
    const id = await backend.findUserIdBySpotifyId(spotifyId);
    if (!id) return null;
    const user = await this.getUser(id, { fresh: true });
    return user.spotify && user.spotify.id === spotifyId ? user : null;
  }

  async createOrUpdateFromSpotify(profile, tokens, requestedUserId) {
    // 1. Verificar se esse Spotify ID já tem conta registrada
    let user = await this.findUserBySpotifyId(profile.id);

    // 2. Se não existir, usar o ID pedido pelo painel ou gerar um novo
    if (!user) {
      let targetId = requestedUserId;
      if (!targetId || targetId === 'default' || (await this.getUser(targetId, { fresh: true })).spotify) {
        targetId = 'usr_' + crypto.randomBytes(6).toString('hex');
      }
      user = await this.getUser(targetId, { fresh: true });
    }

    user.spotify = {
      id: profile.id,
      displayName: profile.display_name || profile.id,
      email: profile.email || null,
      avatar: profile.images && profile.images.length > 0 ? profile.images[0].url : null,
      product: profile.product || 'free',
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || (user.spotify ? user.spotify.refreshToken : null),
      tokenExpiresAt: Date.now() + ((tokens.expires_in || 3600) * 1000),
      connectedAt: Date.now()
    };
    user.restoreBlocked = false;
    // Quando conecta via Spotify, o modo passa automaticamente a ser 'api'
    user.config.detectionMode = 'api';
    await this.writeUser(user);
    await backend.setSpotifyIndex(profile.id, user.id);
    return user;
  }

  // Restaura a conexão Spotify a partir da chave da URL do OBS (dados perdidos após restart)
  async restoreSpotifyFromKey(userId, keyData) {
    const id = normalizeId(userId);
    if (!keyData || keyData.u !== id || !keyData.r) return null;

    const current = await this.getUser(id);
    if (current.spotify || current.restoreBlocked) return null;

    const user = await this.updateUser(id, (u) => {
      if (u.spotify || u.restoreBlocked) return;
      u.spotify = {
        id: keyData.s || null,
        displayName: keyData.n || keyData.s || 'Spotify',
        email: null,
        avatar: null,
        product: null,
        accessToken: null,
        refreshToken: keyData.r,
        tokenExpiresAt: 0,
        connectedAt: Date.now(),
        restored: true
      };
      u.config.detectionMode = 'api';
    });
    await backend.setSpotifyIndex(keyData.s, id);
    console.log(`Conexão Spotify restaurada pela URL do OBS para ${id}`);
    return user;
  }

  async disconnectSpotify(userId) {
    return this.updateUser(userId, (u) => {
      u.restoreBlocked = true;
      u.spotify = null;
      u.config.detectionMode = 'demo';
    });
  }
}

module.exports = new UserStore();
module.exports.DEFAULT_CONFIG = DEFAULT_CONFIG;
