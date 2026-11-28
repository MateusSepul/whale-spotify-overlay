(function() {
  let ws = null;
  let currentMedia = null;
  let currentConfig = null;
  let progressTimer = null;
  let hidePauseTimer = null;
  let dynamicAccentColor = null;

  // Elementos do DOM
  const wrapper = document.getElementById('overlay-wrapper');
  const card = document.getElementById('spotify-card');
  const coverImg = document.getElementById('track-cover');
  const coverContainer = document.getElementById('cover-container');
  const equalizerBadge = document.getElementById('equalizer-badge');
  const trackTitle = document.getElementById('track-title');
  const trackArtist = document.getElementById('track-artist');
  const spotifyBadge = document.getElementById('spotify-badge');
  const progressSection = document.getElementById('progress-section');
  const progressBarFill = document.getElementById('progress-bar-fill');
  const timeRow = document.getElementById('time-row');
  const currentTimeEl = document.getElementById('current-time');
  const totalTimeEl = document.getElementById('total-time');
  const visContainer = document.getElementById('card-vis-container');
  const visCanvas = document.getElementById('vis-canvas');
  const visVideo = document.getElementById('vis-video');

  if (window.WMPVisualizer && visContainer && visCanvas) {
    window.WMPVisualizer.init(visContainer, visCanvas, visVideo);
  }

  function getUserId() {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('id') || params.get('u') || params.get('userId') || params.get('user');
    if (fromUrl) return fromUrl;
    // No painel (preview), usa o mesmo ID salvo pelo settings.js
    if (!document.body.classList.contains('overlay-page')) {
      try {
        const saved = localStorage.getItem('whale_user_id');
        if (saved) return saved;
      } catch (e) {}
    }
    return 'default';
  }

  const currentUserId = getUserId();

  // Chave de restauração (?k=) da URL do OBS: reconecta o Spotify se o servidor reiniciar sem dados
  const restoreParam = new URLSearchParams(window.location.search).get('k');
  const apiQuery = `userId=${encodeURIComponent(currentUserId)}` +
    (restoreParam ? `&k=${encodeURIComponent(restoreParam)}` : '');

  let lastConfigJson = '';

  function fetchConfig() {
    return fetch(`/api/config?${apiQuery}`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(cfg => {
        if (!cfg || cfg.error) return;
        const json = JSON.stringify(cfg);
        if (json === lastConfigJson) return; // nada mudou (polling)
        applyConfig(cfg);
      })
      .catch(() => {});
  }

  function fetchMedia() {
    return fetch(`/api/media?${apiQuery}`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(med => { if (med && !med.error && (med.title || med.isPlaying === false)) updateMedia(med); })
      .catch(() => {});
  }

  // Carregar dados iniciais imediatamente via REST para evitar delay visual
  fetchConfig();
  fetchMedia();

  // ---- Conexão em tempo real resiliente (OBS fica aberto por horas) ----
  // realtimeMode = true  -> servidor tradicional com WebSocket (modo local, Koyeb, Render...)
  // realtimeMode = false -> hospedagem serverless (Vercel): polling HTTP
  let realtimeMode = true;
  let reconnectDelay = 1000;
  let reconnectTimer = null;
  let lastMessageAt = 0;
  let pingTimer = null;
  let fallbackPollTimer = null;

  function startFallbackPolling() {
    if (fallbackPollTimer) return;
    // Enquanto o WebSocket estiver fora, consulta via HTTP para o overlay nunca congelar
    fallbackPollTimer = setInterval(fetchMedia, 3000);
  }

  function stopFallbackPolling() {
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    startFallbackPolling();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWS();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  }

  function connectWS() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket;
    try {
      socket = new WebSocket(`${protocol}//${window.location.host}?${apiQuery}`);
    } catch (e) {
      scheduleReconnect();
      return;
    }
    ws = socket;

    socket.onopen = () => {
      console.log(`Conectado ao servidor do Overlay para o usuário [${currentUserId}]!`);
      reconnectDelay = 1000;
      lastMessageAt = Date.now();
      stopFallbackPolling();
    };

    socket.onmessage = (event) => {
      lastMessageAt = Date.now();
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'config') {
          applyConfig(msg.data);
        } else if (msg.type === 'media') {
          updateMedia(msg.data);
        }
      } catch (err) {
        console.error('Erro ao processar mensagem WS:', err);
      }
    };

    socket.onclose = () => {
      if (ws === socket) ws = null;
      console.log('Conexão WS perdida, reconectando...');
      scheduleReconnect();
    };

    socket.onerror = () => {
      try { socket.close(); } catch (e) {}
    };
  }

  // Heartbeat: o servidor envia mídia a cada ~1,5s. Silêncio prolongado = conexão morta.
  pingTimer = setInterval(() => {
    if (!realtimeMode) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {}
      if (Date.now() - lastMessageAt > 45000) {
        console.log('Sem dados do servidor há 45s, forçando reconexão...');
        try { ws.close(); } catch (e) {}
      }
    } else if (!ws && !reconnectTimer) {
      connectWS();
    }
  }, 20000);

  // Keep-alive HTTP: impede que hospedagens grátis (ex: Render) hibernem com o overlay aberto no OBS
  setInterval(() => {
    if (realtimeMode) fetch('/healthz', { cache: 'no-store' }).catch(() => {});
  }, 4 * 60 * 1000);

  // Quando a cena volta a ficar visível ou a rede retorna, sincroniza na hora
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      fetchMedia();
      if (realtimeMode && !ws) connectWS();
    }
  });
  window.addEventListener('online', () => {
    reconnectDelay = 1000;
    fetchConfig();
    fetchMedia();
    if (realtimeMode && !ws) connectWS();
  });

  // Modo polling (Vercel): consulta mídia e configuração em intervalos
  function startPollingMode(runtime) {
    realtimeMode = false;
    const mediaMs = Math.max(1500, runtime.pollIntervalMs || 2500);
    const configMs = Math.max(3000, runtime.configPollIntervalMs || 10000);
    console.log(`Modo polling: mídia a cada ${mediaMs}ms, visual a cada ${configMs}ms`);
    setInterval(fetchMedia, mediaMs);
    setInterval(fetchConfig, configMs);
  }

  function initConnection() {
    fetch('/api/runtime', { cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(runtime => {
        if (runtime && runtime.realtime === false) startPollingMode(runtime);
        else connectWS();
      })
      .catch(() => connectWS());
  }

  function formatTime(seconds) {
    if (!seconds || isNaN(seconds) || seconds < 0) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  }

  function applyConfig(config) {
    if (!config) return;
    currentConfig = config;
    lastConfigJson = JSON.stringify(config);
    window.dispatchEvent(new CustomEvent('whale:config', { detail: config }));

    // Aplicar Tema
    const themes = ['theme-glass', 'theme-vinyl', 'theme-cyberpunk', 'theme-minimal', 'theme-pill', 'theme-cassette', 'theme-card', 'theme-wmp', 'theme-winamp', 'theme-orb', 'theme-radio', 'theme-lcd', 'theme-disc'];
    const wasDisc = card.classList.contains('theme-disc');
    themes.forEach(t => card.classList.remove(t));
    card.classList.add(`theme-${config.theme || 'glass'}`);
    if (!wasDisc && config.theme === 'disc' && currentMedia && currentMedia.title &&
        currentMedia.title !== 'Nada tocando agora' && typeof discAnnounce === 'function') {
      setTimeout(() => discAnnounce(currentMedia), 50);
    }

    // Formato da Capa
    const shapes = ['cover-shape-rounded', 'cover-shape-circle', 'cover-shape-square'];
    shapes.forEach(s => card.classList.remove(s));
    card.classList.add(`cover-shape-${config.coverShape || 'rounded'}`);

    // Modo Vinil: Capa Ocupando Círculo Inteiro
    if (config.vinylFullCover) {
      card.classList.add('vinyl-full-cover');
    } else {
      card.classList.remove('vinyl-full-cover');
    }

    // Visibilidade dos Elementos
    coverContainer.style.display = config.showCover ? 'block' : 'none';
    progressSection.style.display = config.showProgress ? 'flex' : 'none';
    timeRow.style.display = config.showTime ? 'flex' : 'none';
    spotifyBadge.style.display = config.showPlatformBadge ? 'inline-flex' : 'none';
    equalizerBadge.style.display = config.showEqualizer ? 'flex' : 'none';

    // Variáveis CSS de Estilo e Cores
    const root = document.documentElement;
    root.style.setProperty('--font-family', `'${config.fontFamily}', sans-serif`);
    root.style.setProperty('--title-size', `${config.titleSize}px`);
    root.style.setProperty('--artist-size', `${config.artistSize}px`);
    root.style.setProperty('--font-weight', config.fontWeight || '600');
    root.style.setProperty('--border-radius', `${config.borderRadius}px`);
    root.style.setProperty('--blur-amount', `${config.blurAmount}px`);
    root.style.setProperty('--glow-intensity', (config.glowIntensity / 100).toString());
    root.style.setProperty('--scale', (config.scale / 100).toString());

    // Se a cor dinâmica não estiver ativa ou não houver cor extraída, usa a cor das configurações
    if (!config.useDynamicColor || !dynamicAccentColor) {
      applyAccentColor(config.accentColor || '#1DB954');
    }

    root.style.setProperty('--bg-color', config.bgColor || '#111217');
    root.style.setProperty('--bg-opacity', (config.bgOpacity / 100).toString());
    root.style.setProperty('--text-color', config.textColor || '#FFFFFF');
    root.style.setProperty('--secondary-text-color', config.secondaryTextColor || '#A0A5B5');

    // Alcance e Parâmetros do Visualizador de Fundo
    if (config.bgVisScope === 'full') {
      document.body.classList.add('vis-scope-full');
    } else {
      document.body.classList.remove('vis-scope-full');
    }

    if (window.WMPVisualizer) {
      window.WMPVisualizer.updateConfig(config);
    }

    // Disco Giratório: velocidade do giro
    const spinSeconds = { slow: 9, normal: 5.5, fast: 2.8 }[config.vinylSpeed] || 5.5;
    root.style.setProperty('--disc-spin', `${spinSeconds}s`);

    // Aplicar Customização e Animações da Barra de Tempo
    applyProgressBarConfig(config);

    // Marquee
    checkMarquee();
  }

  function ensureProgressBarElements() {
    if (!progressBarFill) return;
    if (!document.getElementById('progress-bar-fx')) {
      const fx = document.createElement('div');
      fx.id = 'progress-bar-fx';
      fx.className = 'progress-bar-fx';
      progressBarFill.appendChild(fx);
    }
    if (!document.getElementById('progress-bar-head')) {
      const head = document.createElement('div');
      head.id = 'progress-bar-head';
      head.className = 'progress-bar-head';
      progressBarFill.appendChild(head);
    }
  }

  function applyProgressBarConfig(config) {
    ensureProgressBarElements();
    if (!card) return;

    const root = document.documentElement;

    // 1. Estilo de Animação
    const animStyles = [
      'pbar-anim-none', 'pbar-anim-shimmer', 'pbar-anim-pulse', 'pbar-anim-wave',
      'pbar-anim-stripes', 'pbar-anim-rainbow', 'pbar-anim-laser', 'pbar-anim-audio_bounce',
      'pbar-anim-glow_head'
    ];
    animStyles.forEach(cls => card.classList.remove(cls));
    const animStyle = config.progressAnimStyle || 'shimmer';
    if (animStyle !== 'none') {
      card.classList.add(`pbar-anim-${animStyle}`);
    }

    // 2. Efeito do Marcador da Ponta (Head Effect)
    const headEffects = [
      'pbar-head-none', 'pbar-head-glow_orb', 'pbar-head-pill', 'pbar-head-diamond',
      'pbar-head-sparkle', 'pbar-head-pulse_ring'
    ];
    headEffects.forEach(cls => card.classList.remove(cls));
    const headEffect = config.progressHeadEffect || 'glow_orb';
    card.classList.add(`pbar-head-${headEffect}`);

    // 3. Estilo do Trilho / Fundo
    const trackStyles = [
      'pbar-track-glass', 'pbar-track-dark', 'pbar-track-glow_track',
      'pbar-track-dotted', 'pbar-track-inset'
    ];
    trackStyles.forEach(cls => card.classList.remove(cls));
    const trackStyle = config.progressTrackStyle || 'glass';
    card.classList.add(`pbar-track-${trackStyle}`);

    // 4. Estilo do Tempo
    const timeStyles = ['pbar-time-glow', 'pbar-time-badge', 'pbar-time-clean'];
    timeStyles.forEach(cls => card.classList.remove(cls));
    const timeStyle = config.progressTimeStyle || 'glow';
    card.classList.add(`pbar-time-${timeStyle}`);

    // 5. Variáveis CSS
    const speed = config.progressAnimSpeed !== undefined ? config.progressAnimSpeed : 2.0;
    const height = config.progressBarHeight !== undefined ? config.progressBarHeight : 5;
    const radius = config.progressBarRadius !== undefined ? config.progressBarRadius : 6;
    const glow = config.progressGlow !== undefined ? config.progressGlow : 65;

    root.style.setProperty('--pbar-speed', `${speed}s`);
    root.style.setProperty('--pbar-height', `${height}px`);
    root.style.setProperty('--pbar-radius', `${radius}px`);
    root.style.setProperty('--pbar-glow', (glow / 100).toString());

    // 6. Cores do Preenchimento
    if (config.progressFillColorType === 'custom' && config.progressCustomColor) {
      root.style.setProperty('--pbar-fill-color', config.progressCustomColor);
      root.style.setProperty('--pbar-glow-color', config.progressCustomColor);
    } else if (config.progressFillColorType === 'gradient' && config.progressCustomGradientEnd) {
      const start = config.progressCustomColor || 'var(--accent-color)';
      const end = config.progressCustomGradientEnd;
      root.style.setProperty('--pbar-fill-color', `linear-gradient(90deg, ${start}, ${end})`);
      root.style.setProperty('--pbar-glow-color', end);
    } else {
      root.style.setProperty('--pbar-fill-color', 'var(--accent-color)');
      root.style.setProperty('--pbar-glow-color', 'var(--accent-color)');
    }
  }

  function applyAccentColor(hex) {
    const root = document.documentElement;
    root.style.setProperty('--accent-color', hex);
    const rgb = hexToRgb(hex);
    if (rgb) {
      root.style.setProperty('--accent-rgb', `${rgb.r}, ${rgb.g}, ${rgb.b}`);
      if (window.WMPVisualizer) {
        window.WMPVisualizer.setAccentColor(rgb);
      }
    }
  }

  function hexToRgb(hex) {
    const cleanHex = hex.replace('#', '');
    if (cleanHex.length === 3) {
      return {
        r: parseInt(cleanHex[0] + cleanHex[0], 16),
        g: parseInt(cleanHex[1] + cleanHex[1], 16),
        b: parseInt(cleanHex[2] + cleanHex[2], 16)
      };
    } else if (cleanHex.length === 6) {
      return {
        r: parseInt(cleanHex.substring(0, 2), 16),
        g: parseInt(cleanHex.substring(2, 4), 16),
        b: parseInt(cleanHex.substring(4, 6), 16)
      };
    }
    return null;
  }

  function extractDominantColor(img) {
    try {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      canvas.width = 40;
      canvas.height = 40;
      ctx.drawImage(img, 0, 0, 40, 40);
      const data = ctx.getImageData(0, 0, 40, 40).data;
      
      let bestR = 29, bestG = 185, bestB = 84;
      let maxScore = -1;

      for (let i = 0; i < data.length; i += 16) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        
        // Evita tons muito escuros ou muito brancos
        const brightness = (r * 299 + g * 587 + b * 114) / 1000;
        if (brightness < 40 || brightness > 220) continue;

        // Mede a saturação
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const saturation = max === 0 ? 0 : (max - min) / max;
        
        const score = saturation * 2 + (brightness / 255);
        if (score > maxScore) {
          maxScore = score;
          bestR = r;
          bestG = g;
          bestB = b;
        }
      }

      const toHex = (c) => c.toString(16).padStart(2, '0');
      const hex = `#${toHex(bestR)}${toHex(bestG)}${toHex(bestB)}`;
      dynamicAccentColor = hex;

      if (currentConfig && currentConfig.useDynamicColor) {
        applyAccentColor(hex);
      }
    } catch (e) {
      // Caso haja restrição de CORS na imagem, mantém a cor configurada
    }
  }

  // ===================================================
  // WIDGET DISCO GIRATÓRIO (theme-disc)
  // Só o disco girando com a capa; o nome aparece apenas quando a música troca.
  // ===================================================
  const disc = (() => {
    const stage = document.createElement('div');
    stage.className = 'disc-stage';
    stage.innerHTML = `
      <div class="disc-glow"></div>
      <div class="disc-ring"></div>
      <div class="disc-bump">
        <div class="disc-spin">
          <div class="disc-record">
            <div class="disc-art-wrap"><img class="disc-art" alt=""></div>
            <div class="disc-grooves"></div>
          </div>
        </div>
        <div class="disc-shine"></div>
        <div class="disc-hole"></div>
      </div>`;

    const banner = document.createElement('div');
    banner.className = 'disc-banner';
    banner.innerHTML = `
      <div class="disc-now">
        <span class="disc-eq"><i></i><i></i><i></i></span>
        <span>Tocando agora</span>
      </div>
      <div class="disc-title"></div>
      <div class="disc-artist"></div>`;

    card.appendChild(stage);
    card.appendChild(banner);

    // Capa quebrada: mostra o selo colorido no lugar
    stage.querySelector('.disc-art').addEventListener('error', () => card.classList.remove('disc-has-cover'));
    stage.querySelector('.disc-art').addEventListener('load', () => card.classList.add('disc-has-cover'));

    return {
      stage,
      banner,
      spin: stage.querySelector('.disc-spin'),
      artWrap: stage.querySelector('.disc-art-wrap'),
      art: stage.querySelector('.disc-art'),
      title: banner.querySelector('.disc-title'),
      artist: banner.querySelector('.disc-artist'),
      timers: []
    };
  })();

  function isDiscTheme() {
    return card.classList.contains('theme-disc');
  }

  function discClearTimers() {
    disc.timers.forEach(clearTimeout);
    disc.timers = [];
  }

  function discLater(fn, ms) {
    disc.timers.push(setTimeout(fn, ms));
  }

  function discSetCover(url) {
    if (url) {
      disc.art.src = url;
      card.classList.add('disc-has-cover');
    } else {
      disc.art.removeAttribute('src');
      card.classList.remove('disc-has-cover');
    }
  }

  // Troca animada: a capa antiga gira para fora e a nova entra girando
  function discSwapCover(newUrl) {
    const oldUrl = disc.art.getAttribute('src');
    if (oldUrl) {
      const ghost = document.createElement('img');
      ghost.className = 'disc-art disc-art-ghost';
      ghost.src = oldUrl;
      disc.artWrap.appendChild(ghost);
      ghost.addEventListener('animationend', () => ghost.remove());
      setTimeout(() => ghost.remove(), 1500);
    }

    discSetCover(newUrl);
    disc.art.classList.remove('disc-art-enter');
    void disc.art.offsetWidth;
    disc.art.classList.add('disc-art-enter');

    card.classList.remove('disc-changing');
    void card.offsetWidth;
    card.classList.add('disc-changing');
    setTimeout(() => card.classList.remove('disc-changing'), 1300);
  }

  function discAnnounce(media) {
    discClearTimers();
    const holdMs = Math.max(2, Math.min(30, Number(currentConfig && currentConfig.discNameDuration) || 6)) * 1000;
    const wasVisible = card.classList.contains('disc-announce');

    const show = () => {
      disc.title.textContent = media.title || '';
      disc.artist.textContent = media.artist || '';
      card.classList.add('disc-announce');
      discLater(() => card.classList.remove('disc-announce'), holdMs);
    };

    if (wasVisible) {
      // Troca rápida: recolhe o nome anterior e mostra o novo
      card.classList.remove('disc-announce');
      discLater(show, 750);
    } else {
      discLater(show, 450);
    }
  }

  function discOnMedia(media, previousMedia) {
    const hadTrack = previousMedia && previousMedia.title && previousMedia.title !== 'Nada tocando agora';
    const isRealTrack = media.title && media.title !== 'Nada tocando agora';
    const changed = isRealTrack && (!hadTrack || previousMedia.title !== media.title || previousMedia.artist !== media.artist);
    const coverChanged = (media.coverUrl || '') !== (disc.art.getAttribute('src') || '');

    if (!changed) {
      if (coverChanged) discSetCover(media.coverUrl);
      return;
    }

    const animate = isDiscTheme() && (!currentConfig || currentConfig.enableTransitions !== false);
    if (animate && hadTrack) {
      discSwapCover(media.coverUrl);
    } else {
      discSetCover(media.coverUrl);
    }

    if (isDiscTheme()) {
      discAnnounce(media);
    } else {
      disc.title.textContent = media.title || '';
      disc.artist.textContent = media.artist || '';
    }
  }

  // Usado pelo botão "Testar animação" do painel
  function replayDiscChange() {
    if (!currentMedia || !currentMedia.title) return;
    discSwapCover(currentMedia.coverUrl || disc.art.getAttribute('src'));
    discAnnounce(currentMedia);
  }

  function checkMarquee() {
    if (!currentConfig || !currentConfig.textMarquee) {
      trackTitle.classList.remove('animate-marquee');
      return;
    }
    const marqueeBox = document.getElementById('marquee-box');
    if (trackTitle.scrollWidth > marqueeBox.clientWidth) {
      trackTitle.classList.add('animate-marquee');
    } else {
      trackTitle.classList.remove('animate-marquee');
    }
  }

  let transitionTimer = null;
  function triggerThemeTransition() {
    if (!card) return;
    card.classList.remove('track-transitioning');
    void card.offsetWidth;
    card.classList.add('track-transitioning');

    if (transitionTimer) clearTimeout(transitionTimer);
    transitionTimer = setTimeout(() => {
      card.classList.remove('track-transitioning');
    }, 1100);
  }

  function updateMedia(media) {
    if (!media) return;

    // Nada tocando: mantém a última faixa como pausada (ou um placeholder neutro)
    if (!media.title) {
      if (currentMedia && currentMedia.title) {
        if (!currentMedia.isPlaying) return;
        media = { ...currentMedia, isPlaying: false };
      } else {
        media = { title: 'Nada tocando agora', artist: 'Spotify', isPlaying: false, position: 0, duration: 0 };
      }
    }
    const isNewTrack = currentMedia && (currentMedia.title !== media.title || currentMedia.artist !== media.artist);
    
    if (isNewTrack && (!currentConfig || currentConfig.enableTransitions !== false)) {
      triggerThemeTransition();
    }
    
    const previousMedia = currentMedia;
    currentMedia = { ...media };
    window.dispatchEvent(new CustomEvent('whale:media', { detail: currentMedia }));
    discOnMedia(media, previousMedia);

    if (window.WMPVisualizer) {
      window.WMPVisualizer.updateMedia(media);
    }

    // Atualizar Capa
    if (media.coverUrl && coverImg.src !== media.coverUrl) {
      coverImg.crossOrigin = "Anonymous";
      coverImg.onload = () => extractDominantColor(coverImg);
      coverImg.src = media.coverUrl;
    }

    // Atualizar Textos
    trackTitle.textContent = media.title || 'Sem título';
    trackArtist.textContent = media.artist || 'Artista desconhecido';
    checkMarquee();

    // Atualizar Estado de Playback
    if (media.isPlaying) {
      card.classList.remove('is-paused');
      card.classList.add('is-playing');
      equalizerBadge.classList.remove('eq-paused');
      equalizerBadge.classList.add('eq-playing');

      if (hidePauseTimer) {
        clearTimeout(hidePauseTimer);
        hidePauseTimer = null;
      }
      wrapper.classList.remove('paused-hidden');
    } else {
      card.classList.remove('is-playing');
      card.classList.add('is-paused');
      equalizerBadge.classList.remove('eq-playing');
      equalizerBadge.classList.add('eq-paused');

      if (currentConfig && currentConfig.hideWhenPaused) {
        if (!hidePauseTimer) {
          hidePauseTimer = setTimeout(() => {
            wrapper.classList.add('paused-hidden');
          }, (currentConfig.hideDelay || 5) * 1000);
        }
      }
    }

    // Progresso e Duração
    totalTimeEl.textContent = formatTime(media.duration);
    updateProgressUI();

    // Sincronizador de Progresso Local (baseado em relógio: imune a timers atrasados no OBS)
    currentMedia.syncedAt = Date.now();
    currentMedia.basePosition = Number(media.position) || 0;
    if (!progressTimer) {
      progressTimer = setInterval(tickProgress, 500);
    }
  }

  function tickProgress() {
    if (!currentMedia || !currentMedia.isPlaying || !(currentMedia.duration > 0)) return;
    const elapsed = (Date.now() - (currentMedia.syncedAt || Date.now())) / 1000;
    currentMedia.position = Math.min(currentMedia.duration, currentMedia.basePosition + elapsed);
    updateProgressUI();
  }

  function updateProgressUI() {
    if (!currentMedia) return;
    currentTimeEl.textContent = formatTime(currentMedia.position);
    if (currentMedia.duration > 0) {
      const pct = Math.min(100, Math.max(0, (currentMedia.position / currentMedia.duration) * 100));
      progressBarFill.style.width = `${pct}%`;
    } else {
      progressBarFill.style.width = '0%';
    }
  }

  // API para o painel (settings.js) atualizar o preview na hora, sem depender do WebSocket
  window.WhaleOverlay = {
    applyConfig,
    updateMedia,
    replayDiscChange,
    refresh: () => { fetchConfig(); fetchMedia(); }
  };

  // Inicializar conexão (WebSocket ou polling, conforme o servidor)
  initConnection();
})();
