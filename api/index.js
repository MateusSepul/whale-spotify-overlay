// Ponto de entrada na Vercel (serverless). Sem WebSocket: o overlay usa polling HTTP.
// Variáveis necessárias no painel da Vercel: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, TOKEN_SECRET
// e o Upstash Redis (Storage → Upstash), que cria UPSTASH_REDIS_REST_URL/TOKEN ou KV_REST_API_URL/TOKEN.
const { createApp } = require('../src/app');

module.exports = createApp({ serverless: true });
