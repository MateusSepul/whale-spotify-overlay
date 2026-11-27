const fs = require('fs');
const os = require('os');
const path = require('path');

// Armazenamento de chave/valor (JSON) com dois backends:
//  - Arquivos locais (modo local / servidores com disco: start.bat, Koyeb, Render, Railway)
//  - Redis REST da Upstash (Vercel e outras hospedagens serverless sem disco)

const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const PREFIX = 'whale:';

function resolveDataDir() {
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  // Na Vercel só /tmp é gravável (e é temporário)
  if (IS_SERVERLESS) return path.join(os.tmpdir(), 'whale-data');
  return path.join(__dirname, '..', 'data');
}

class FileBackend {
  constructor() {
    this.kind = 'file';
    this.dataDir = resolveDataDir();
    this.usersDir = path.join(this.dataDir, 'users');
    try {
      fs.mkdirSync(this.usersDir, { recursive: true });
    } catch (e) {
      console.error('Não foi possível criar a pasta de dados:', e.message);
    }
  }

  safeId(id) {
    return String(id || 'default').replace(/[^a-zA-Z0-9_\-]/g, '_');
  }

  userPath(id) {
    return path.join(this.usersDir, `${this.safeId(id)}.json`);
  }

  async getUser(id) {
    try {
      const file = this.userPath(id);
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      console.error(`Erro ao ler usuário ${id}:`, e.message);
      return null;
    }
  }

  async setUser(id, data) {
    try {
      fs.writeFileSync(this.userPath(id), JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
      console.error(`Erro ao salvar usuário ${id}:`, e.message);
    }
  }

  async findUserIdBySpotifyId(spotifyId) {
    try {
      for (const file of fs.readdirSync(this.usersDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const user = JSON.parse(fs.readFileSync(path.join(this.usersDir, file), 'utf8'));
          if (user && user.spotify && user.spotify.id === spotifyId) return user.id;
        } catch (e) {}
      }
    } catch (e) {}
    return null;
  }

  async setSpotifyIndex() {
    // O backend de arquivos procura varrendo a pasta
  }
}

class RedisBackend {
  constructor() {
    this.kind = 'redis';
  }

  async command(args) {
    const res = await fetch(REDIS_URL.replace(/\/$/, ''), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      throw new Error(`Redis ${args[0]} falhou: HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data.error) throw new Error(`Redis: ${data.error}`);
    return data.result;
  }

  async getUser(id) {
    try {
      const raw = await this.command(['GET', `${PREFIX}user:${id}`]);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.error(`Erro ao ler usuário ${id} do Redis:`, e.message);
      throw e;
    }
  }

  async setUser(id, data) {
    await this.command(['SET', `${PREFIX}user:${id}`, JSON.stringify(data)]);
  }

  async findUserIdBySpotifyId(spotifyId) {
    try {
      return (await this.command(['GET', `${PREFIX}spotify:${spotifyId}`])) || null;
    } catch (e) {
      return null;
    }
  }

  async setSpotifyIndex(spotifyId, userId) {
    if (!spotifyId) return;
    try {
      await this.command(['SET', `${PREFIX}spotify:${spotifyId}`, userId]);
    } catch (e) {}
  }
}

const backend = REDIS_URL && REDIS_TOKEN ? new RedisBackend() : new FileBackend();

if (IS_SERVERLESS && backend.kind === 'file') {
  console.warn('AVISO: rodando sem Redis em ambiente serverless. Os dados ficam em /tmp e serão perdidos. Conecte o Upstash Redis no painel da Vercel.');
}

module.exports = { backend, IS_SERVERLESS };
