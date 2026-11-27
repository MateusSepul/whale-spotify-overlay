const crypto = require('crypto');

// Chave de restauração embutida na URL do OBS (?k=...).
// Em hospedagens sem disco persistente (ex: Render grátis) os arquivos de usuário
// somem a cada restart. Com esta chave o overlay reconecta o Spotify sozinho,
// sem o streamer precisar fazer login de novo.
// O conteúdo é criptografado (AES-256-GCM) com TOKEN_SECRET, que só o servidor conhece.

function getKey() {
  const secret = process.env.TOKEN_SECRET;
  if (!secret) return null;
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function isEnabled() {
  return Boolean(getKey());
}

function create(user) {
  const key = getKey();
  if (!key || !user || !user.spotify || !user.spotify.refreshToken) return null;

  const payload = JSON.stringify({
    u: user.id,
    s: user.spotify.id,
    n: user.spotify.displayName || user.spotify.id,
    r: user.spotify.refreshToken
  });

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

function read(token) {
  const key = getKey();
  if (!key || !token || typeof token !== 'string' || token.length > 4096) return null;

  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const encrypted = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const json = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    const data = JSON.parse(json);
    if (!data || !data.u || !data.r) return null;
    return data;
  } catch (e) {
    return null;
  }
}

module.exports = { isEnabled, create, read };
