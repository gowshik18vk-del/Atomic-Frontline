import '@fontsource/rajdhani/500.css';
import '@fontsource/rajdhani/600.css';
import '@fontsource/rajdhani/700.css';
import '@fontsource/barlow-condensed/600.css';
import './ui/hud.css';
import './ui/hud_editor.css';
import { Game } from './game/Game.js';
import { Multiplayer } from './game/Multiplayer.js';
import { Menu, loadSettings, saveSettings } from './ui/Menu.js';
import { TouchControls } from './ui/TouchControls.js';
import { HudEditor } from './ui/HudEditor.js';
import { HudLayoutService } from './services/hudLayoutService.js';
import { detectDevice } from './core/Device.js';
import { auth, firebaseApp, firebaseConfigured, prepareAuth, watchAuth } from './auth/firebase.js';
import { getFunctions, httpsCallable } from 'firebase/functions';
import pkg from '../package.json';

const settings = loadSettings();

// ---- Device Selection Modal (runs before anything else) ----
/**
 * Shows the platform choice modal if the user hasn't made a choice yet.
 * Returns a promise that resolves with the user's choice ('pc' or 'mobile').
 * The choice is stored in localStorage and overrides automatic detection for quality.
 */
function showDeviceSelection() {
  return new Promise((resolve) => {
    const modal = document.getElementById('deviceSelectModal');
    const saved = localStorage.getItem('atomicfrontline.deviceChoice');
    const remember = localStorage.getItem('atomicfrontline.rememberDevice') === '1';

    if (remember && (saved === 'pc' || saved === 'mobile')) {
      modal?.remove();
      resolve(saved);
      return;
    }

    if (!modal) {
      resolve(detectDevice().mobile ? 'mobile' : 'pc');
      return;
    }

    const hwMobile = detectDevice().mobile || (window.Capacitor?.isNativePlatform?.() && window.Capacitor?.getPlatform?.() === 'android');
    const recChoice = saved === 'pc' || saved === 'mobile' ? saved : (hwMobile ? 'mobile' : 'pc');
    const rememberCheck = modal.querySelector('#deviceRememberCheck');
    const buttons = modal.querySelectorAll('.device-option');
    buttons.forEach((btn) => {
      const isRec = btn.dataset.choice === recChoice;
      btn.classList.toggle('is-recommended', isRec);
      const badge = btn.querySelector('.device-rec-badge');
      if (badge) badge.hidden = !isRec;
    });

    modal.style.display = 'flex';
    let settled = false;
    const handleChoice = (choice) => {
      if (settled || (choice !== 'pc' && choice !== 'mobile')) return;
      settled = true;
      window.removeEventListener('keydown', keyHandler);
      localStorage.setItem('atomicfrontline.deviceChoice', choice);
      if (rememberCheck?.checked) {
        localStorage.setItem('atomicfrontline.rememberDevice', '1');
      } else {
        localStorage.removeItem('atomicfrontline.rememberDevice');
      }
      modal.style.animation = 'deviceSelectIn 0.2s reverse both';
      setTimeout(() => { modal.remove(); resolve(choice); }, 200);
    };
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => handleChoice(btn.dataset.choice));
      btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleChoice(btn.dataset.choice); } });
    });
    const keyHandler = (e) => {
      if (e.key === 'p' || e.key === 'P') { handleChoice('pc'); }
      else if (e.key === 'm' || e.key === 'M') { handleChoice('mobile'); }
    };
    window.addEventListener('keydown', keyHandler);
  });
}

function isNativeGameShell() {
  return !!(
    window.atomicDesktop?.isDesktop ||
    (window.Capacitor?.isNativePlatform?.() && window.Capacitor?.getPlatform?.() === 'android')
  );
}

async function verifyBrowserPlayAuth() {
  if (isNativeGameShell()) return true;
  if (!firebaseConfigured || !auth) {
    window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    return false;
  }

  await prepareAuth();
  const user = auth.currentUser || (await new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; unsub(); resolve(auth.currentUser || null); }
    }, 3000);
    const unsub = watchAuth((u) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        unsub();
        resolve(u || null);
      }
    });
  }));

  if (!user) {
    window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    return false;
  }

  // Verify session server-side via local/relay API or Firebase Cloud Function
  const getSessionFromNode = async (forceRefresh = false) => {
    const idToken = await user.getIdToken(forceRefresh);
    const res = await fetch('/api/game/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${idToken}` },
    });
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { unavailable: true };
    if (res.status === 401 && !forceRefresh) return getSessionFromNode(true);
    if (!res.ok) return { rejected: true };
    const data = await res.json();
    return { ok: !!data?.authorized, sessionToken: data?.sessionToken || '' };
  };

  try {
    const nodeSession = await getSessionFromNode(false);
    if (nodeSession.rejected) {
      window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
      return false;
    }
    if (nodeSession.ok) {
      window.__afPlaySessionToken = nodeSession.sessionToken;
      return true;
    }
    if (nodeSession.unavailable && firebaseApp) {
      try {
        const fns = getFunctions(firebaseApp, import.meta.env.VITE_FIREBASE_FUNCTIONS_REGION || 'us-central1');
        const createPlaySession = httpsCallable(fns, 'createPlaySession');
        const cloudRes = await createPlaySession({});
        if (!cloudRes?.data?.authorized) {
          window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
          return false;
        }
        window.__afPlaySessionToken = cloudRes.data.sessionId || '';
      } catch (err) {
        if (err?.code === 'functions/unauthenticated' || err?.code === 'unauthenticated') {
          window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
          return false;
        }
        // If Firebase Functions are not yet deployed on this project, verify fresh Firebase ID token succeeded
        await user.getIdToken(true);
      }
    }
  } catch {
    window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    return false;
  }

  return true;
}

// Enforce browser authentication BEFORE initializing device modal or game engine
verifyBrowserPlayAuth().then((allowed) => {
  if (!allowed) return;
  showDeviceSelection().then((userChoice) => {
    bootGame(userChoice);
  });
});

// All the original main.js code moves into bootGame()
async function bootGame(userChoice) {
  // One device answer for the whole app: CSS gets `is-mobile` (phone/tablet HUD layout), the renderer
  // and the touch layer use detectDevice() directly. The user's choice OVERRIDES auto-detection for
  // quality/profile, but auto-detection still runs for touch capability (so a touch laptop with 'pc'
  // choice still gets touch controls if the pointer is coarse).
  const autoDevice = detectDevice();
  const isMobileProfile = userChoice === 'mobile' || (!userChoice && autoDevice.mobile);
  const isPhoneProfile = userChoice === 'mobile' || (!userChoice && autoDevice.phone);
  document.documentElement.classList.toggle('is-mobile', isMobileProfile);
  document.documentElement.classList.toggle('is-phone', isPhoneProfile);
  const canvas = document.getElementById('game');
  const loading = document.getElementById('loading');

  // Always-on FPS readout pinned to the bottom of the screen. Runs independently of the match loop so it is
  // visible from boot (loading screen, menus and gameplay) instead of only after a match starts.
  const fpsCounterEl = document.getElementById('fpsCounter');
  let fpsFrames = 0;
  let fpsT0 = performance.now();
  function updateFpsCounter(now) {
    fpsFrames++;
    const elapsed = now - fpsT0;
    if (elapsed < 500) return;
    const fps = (fpsFrames * 1000) / elapsed;
    const ms = elapsed / fpsFrames;
    if (fpsCounterEl) {
      const show = settings.fpsCounter !== false;
      fpsCounterEl.style.display = show ? 'flex' : 'none';
      if (show) {
        const g = window.__game;
        const scale = g?.renderer?.internalSize?.scale ?? g?.renderer?.dynScale ?? 1;
        const calls = g?.renderer?.renderer?.info?.render?.calls;
        fpsCounterEl.textContent = calls == null
          ? `${Math.round(fps)} FPS \u00b7 ${ms.toFixed(1)} ms`
          : `${Math.round(fps)} FPS \u00b7 ${ms.toFixed(1)} ms \u00b7 ${Math.round(scale * 100)}% res \u00b7 ${calls} draws`;
        fpsCounterEl.classList.toggle('low', fps < 30);
        fpsCounterEl.classList.toggle('mid', fps >= 30 && fps < 50);
      }
    }
    fpsFrames = 0;
    fpsT0 = now;
  }
  function fpsLoop(now) {
    updateFpsCounter(now);
    requestAnimationFrame(fpsLoop);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { fpsFrames = 0; fpsT0 = performance.now(); }
  });
  requestAnimationFrame(fpsLoop);

  // Loading screen UI references
  const barFill = document.getElementById('loaderBarFill');
  const progressTrack = document.getElementById('loaderProgressTrack');
  const percentEl = document.getElementById('loaderPercent');
  const stageTextEl = document.getElementById('loaderStageText');
  const stageDetailEl = document.getElementById('loaderStageDetail');
  const tipTextEl = document.getElementById('loaderTipText');
  const errorBoxEl = document.getElementById('loaderErrorBox');
  const errorMsgEl = document.getElementById('loaderErrorMsg');
  const btnRetryEl = document.getElementById('btnRetryInit');
  const categoryEl = document.getElementById('loaderCategory');
  const connEl = document.getElementById('loaderConn');
  const connTextEl = document.getElementById('loaderConnText');
  const versionEl = document.getElementById('loaderVersion');
  const buildEl = document.getElementById('loaderBuild');
  const techEl = document.getElementById('loaderTechInfo');
  const serverEl = document.getElementById('loaderServerStatus');
  const cineImg = document.getElementById('cineImg');
  const cineVideo = document.getElementById('cineVideo');
  if (cineVideo) {
    const audioButton = document.getElementById('cineAudioToggle');
    const showVideo = () => {
      cineVideo.classList.add('ready');
      cineImg?.classList.remove('ready');
      if (cineImg) { cineImg.hidden = true; cineImg.style.display = 'none'; }
    };
    const showPoster = () => {
      cineVideo.classList.remove('ready');
      cineVideo.hidden = true;
      if (cineImg) { cineImg.hidden = false; cineImg.style.display = ''; cineImg.classList.add('ready'); }
    };
    cineVideo.volume = 0.65;
    audioButton?.addEventListener('click', async () => {
      cineVideo.muted = false;
      cineVideo.volume = 0.75;
      try {
        await cineVideo.play();
        showVideo();
        audioButton.textContent = '\u266b CINEMATIC AUDIO ON';
        audioButton.classList.add('is-on');
        setTimeout(() => { audioButton.hidden = true; }, 1800);
      } catch {
        audioButton.textContent = 'AUDIO UNAVAILABLE';
      }
    });
    cineVideo.addEventListener('loadeddata', showVideo, { once: true });
    cineVideo.addEventListener('playing', showVideo, { once: true });
    cineVideo.addEventListener('error', showPoster, { once: true });
    cineVideo.addEventListener('ended', () => {
      if (!loading?.isConnected) return;
      cineVideo.currentTime = 0;
      cineVideo.play().catch(() => {});
    });
    cineVideo.play().catch(() => {
      // Browsers block audible autoplay until a gesture. Keep the actual video visible and start it on the first input.
      const startAudioVideo = () => cineVideo.play().then(showVideo).catch(() => {});
      window.addEventListener('pointerdown', startAudioVideo, { once: true });
      window.addEventListener('keydown', startAudioVideo, { once: true });
    });
  }

  // Build identity from the actual package manifest.
  if (versionEl) versionEl.textContent = `VER ${pkg.version}`;
  if (buildEl) buildEl.textContent = pkg.version;

  // Cinematic key art: fade in when decoded; fall back to the dark grade if absent.
  if (cineImg && loading) {
    if (cineImg.complete && cineImg.naturalWidth > 0) cineImg.classList.add('ready');
    else cineImg.addEventListener('load', () => cineImg.classList.add('ready'), { once: true });
    cineImg.addEventListener('error', () => loading.classList.add('no-art'), { once: true });
  }

  // Connection status: honest navigator state, kept live during the whole load.
  function updateConnStatus() {
    const online = navigator.onLine;
    if (connEl) connEl.classList.toggle('offline', !online);
    if (connTextEl) connTextEl.textContent = online ? 'ONLINE' : 'OFFLINE';
    if (serverEl) serverEl.textContent = online ? 'SERVICES \u00b7 STANDBY' : 'SERVICES \u00b7 OFFLINE';
  }
  updateConnStatus();
  addEventListener('online', updateConnStatus);
  addEventListener('offline', updateConnStatus);

  // Technical status: real GPU/WebGL capability, probed once and released immediately.
  (function probeTechInfo() {
    try {
      const probe = document.createElement('canvas');
      const gl = probe.getContext('webgl2') || probe.getContext('webgl');
      if (!gl) {
        if (techEl) techEl.textContent = 'WEBGL UNAVAILABLE';
        return;
      }
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      let name = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      if (typeof name === 'string') {
        name = name.replace(/ANGLE \((.+?)\).*/, '$1').replace(/(Direct3D.*?)( vs .*)?$/i, '$1');
        if (name.length > 40) name = name.slice(0, 39) + '\u2026';
      } else {
        name = 'GPU';
      }
      if (techEl) techEl.textContent = `${gl instanceof WebGL2RenderingContext ? 'WEBGL 2' : 'WEBGL 1'} \u00b7 ${name}`;
      gl.getExtension('WEBGL_lose_context')?.loseContext(); // release the probe context
    } catch (_) {
      if (techEl) techEl.textContent = 'WEBGL 2';
    }
  })();

  // Category label derived from the real initialization stage reported by Game.init().
  const STAGE_CATEGORY = [
    [/^INITIALIZING GAME ENGINE/, 'ENGINE'],
    [/^LOADING GAME ASSETS/, 'ASSETS'],
    [/^LOADING PLAYER DATA/, 'PROFILE'],
    [/^PREPARING ENVIRONMENT/, 'WORLD'],
    [/^INITIALIZING GAME SYSTEMS/, 'SYSTEMS'],
    [/^FINALIZING/, 'DEPLOYMENT'],
  ];
  function setCategory(stage) {
    if (!categoryEl) return;
    categoryEl.textContent = STAGE_CATEGORY.find(([re]) => re.test(stage || ''))?.[1] || 'SYSTEM BOOT';
  }

  // Easy-to-tune loading screen behavior and rotating tactical tips.
  const LOADER = {
    tips: [
      'Stay alert. The front line never sleeps.',
      'Hold the line. Every second counts.',
      'Upgrade your defenses before the next wave.',
      'Fortune favors the prepared.',
    ],
    tipIntervalMs: 3000,
    safetyTimeoutMs: 120000,
    completionPauseMs: 400,
    smoothing: 7.5,
  };

  let tipIndex = 0;
  const tips = Array.isArray(LOADER?.tips) && LOADER.tips.length ? LOADER.tips : [];
  if (tipTextEl && tips.length) tipTextEl.textContent = tips[tipIndex];
  else if (tipTextEl) tipTextEl.textContent = '';

  let tipTimer = null;
  function startTipRotation() {
    if (tipTimer) clearInterval(tipTimer);
    if (!tips.length || !tipTextEl) return;
    tipTimer = setInterval(() => {
      tipTextEl.classList.add('fading');
      setTimeout(() => {
        tipIndex = (tipIndex + 1) % tips.length;
        tipTextEl.textContent = tips[tipIndex];
        tipTextEl.classList.remove('fading');
      }, 350);
    }, LOADER.tipIntervalMs);
  }

  function stopTipRotation() {
    if (tipTimer) {
      clearInterval(tipTimer);
      tipTimer = null;
    }
  }

  startTipRotation();

  // Real progress is smoothed toward a monotonic target; the text and fill share one value.
  let progressTarget = 0;
  let displayedProgress = 0;
  let progressFrame = 0;
  function setProgressTarget(value) {
    progressTarget = Math.max(progressTarget, Math.min(100, Math.max(0, value)));
  }
  function updateLoaderProgress(now) {
    const dt = Math.min(0.05, Math.max(0, (now - (updateLoaderProgress.lastTime || now)) / 1000));
    updateLoaderProgress.lastTime = now;
    displayedProgress += (progressTarget - displayedProgress) * (1 - Math.exp(-LOADER.smoothing * dt));
    if (progressTarget - displayedProgress < 0.08) displayedProgress = progressTarget;
    const value = Math.floor(displayedProgress);
    if (barFill) barFill.style.width = `${displayedProgress}%`;
    if (percentEl) percentEl.textContent = `${value}%`;
    if (progressTrack) progressTrack.setAttribute('aria-valuenow', String(value));
    progressFrame = requestAnimationFrame(updateLoaderProgress);
  }
  progressFrame = requestAnimationFrame(updateLoaderProgress);
  function resetLoaderProgress() {
    cancelAnimationFrame(progressFrame);
    progressTarget = 0;
    displayedProgress = 0;
    updateLoaderProgress.lastTime = 0;
    if (barFill) barFill.style.width = '0%';
    if (percentEl) percentEl.textContent = '0%';
    if (progressTrack) progressTrack.setAttribute('aria-valuenow', '0');
    progressFrame = requestAnimationFrame(updateLoaderProgress);
  }

  let game = new Game(canvas, settings);
  window.__game = game;

  /**
   * Single short cross-fade for the loader. The previous path waited 140 + 200 + 560 ms *after* init had already
   * reported 100%, with the opaque loader still covering a canvas that had not drawn a frame yet.
   */
  async function dismissLoader() {
    if (!loading) return;
    loading.classList.add('is-finishing');
    loading.style.transition = 'opacity 0.4s cubic-bezier(0.16, 1, 0.3, 1)';
    // rAF is the honest "a frame is on screen" signal, but it never fires in a hidden tab, so always fall back.
    const nextFrame = (fallbackMs) => new Promise((resolve) => {
      let done = false;
      const go = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(() => requestAnimationFrame(go));
      setTimeout(go, fallbackMs);
    });
    await nextFrame(400);
    loading.style.opacity = '0';
    await Promise.race([
      new Promise((r) => loading.addEventListener('transitionend', r, { once: true })),
      new Promise((r) => setTimeout(r, 500)),
    ]);
    loading.remove();
    if (cineVideo) { cineVideo.pause(); cineVideo.removeAttribute('src'); cineVideo.querySelector('source')?.removeAttribute('src'); cineVideo.load(); }
    window.__perf?.mark('loader dismissed');
  }

  async function boot() {
    resetLoaderProgress();
    if (errorBoxEl) errorBoxEl.style.display = 'none';
    if (loading) loading.classList.remove('is-finishing');

    try {
      let timeoutId;
      await Promise.race([
        game.init((p, stage, detail) => {
        // The last 4% is the device warm-up in boot() (see below): engine init reports 1.0, but the loader is not
        // actually done until the shaders are compiled.
        const value = Math.max(0, Math.min(96, p * 96));
        setProgressTarget(value);
        if (stageTextEl && stage) stageTextEl.textContent = stage;
        if (stageDetailEl && detail) stageDetailEl.textContent = detail;
        setCategory(stage);
        }),
        new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error('Loading timed out. Check your connection or graphics setup, then retry.')), LOADER.safetyTimeoutMs); }),
      ]).finally(() => clearTimeout(timeoutId));
    } catch (e) {
      console.error('Game initialization failed:', e);
      stopTipRotation();
      if (stageTextEl) stageTextEl.textContent = 'INITIALIZATION ERROR';
      if (stageDetailEl) stageDetailEl.textContent = e.message || 'Check network connection or graphics drivers.';
      setCategory('FAULT');
      if (errorBoxEl) {
        errorBoxEl.style.display = 'flex';
        if (errorMsgEl) errorMsgEl.textContent = e.message || 'Initialization encountered a problem.';
      }
      if (btnRetryEl) {
        btnRetryEl.onclick = () => {
          errorBoxEl.style.display = 'none';
          resetLoaderProgress();
          if (stageTextEl) stageTextEl.textContent = 'INITIALIZING GAME ENGINE';
          if (stageDetailEl) stageDetailEl.textContent = 'Retrying engine initialization...';
          setCategory('SYSTEM BOOT');
          startTipRotation();
          boot();
        };
      }
      return;
    }

    // Ensure full 100% completion is shown smoothly
    setProgressTarget(96);
    if (stageTextEl) stageTextEl.textContent = 'FINALIZING';
    if (stageDetailEl) stageDetailEl.textContent = 'Deployment ready. Welcome to Atomic Frontline.';
    setCategory('DEPLOYMENT');

    stopTipRotation();

    // Everything the first interactive frame needs is built now, BEFORE the loader is dismissed: previously the
    // loader was removed first and Multiplayer/TouchControls/Menu (plus their DOM) were created afterwards, so the
    // screen stayed blank until all of that had run.
    game.multiplayer = new Multiplayer(game);
    game.touchControls = new TouchControls(game);
    const menu = new Menu(game);
    game.menu = menu;

    // Custom HUD editor. It runs with the normal OS cursor and restores the match state on close.
    const hudEditor = new HudEditor({ game, manager: game.hudLayout });
    game.hudEditor = hudEditor;
    // Cloud sync for layouts (only active when the player is signed in).
    game.hudLayout.attachCloud(HudLayoutService, null);

    menu.open(false);
    game.perf?.mark('menu ready');

    // Device warm-up. The first drawn frame compiles every shader the menu camera can see; on this ANGLE/D3D11
    // iGPU that was 95 programs \u2248 28\u201334 s, and it used to happen *after* the loader was gone, so the screen simply
    // froze. Paying it here keeps the bar and the stage text moving and lets the menu appear the instant the loader
    // fades. (It must run after menu.open(): the menu positions the camera, and anything outside that frustum is not
    // compiled by these draws.)
    await game.warmShaders((ratio) => {
      const pct = 96 + ratio * 4;
      setProgressTarget(pct);
      if (stageTextEl) stageTextEl.textContent = 'FINALIZING';
      if (stageDetailEl) stageDetailEl.textContent = `Compiling shaders for this device\u2026 ${Math.round(ratio * 100)}%`;
      setCategory('DEPLOYMENT');
    });

    setProgressTarget(100);
    if (stageDetailEl) stageDetailEl.textContent = 'Deployment ready. Welcome to Atomic Frontline.';

    // Hold at full for a brief beat before the existing fade into the menu.
    await new Promise((resolve) => {
      const waitForFull = () => displayedProgress >= 100 ? resolve() : requestAnimationFrame(waitForFull);
      waitForFull();
    });
    cancelAnimationFrame(progressFrame);
    await new Promise((resolve) => setTimeout(resolve, LOADER.completionPauseMs));

    game.finishStartup();

    game.onMatchEnd = (result) => {
      const outcome = typeof result === 'string' ? result : result?.won || 'DEFEAT';
      // The match is over: end any insertion that is still running (the player may have died or
      // won mid-descent). Without this the skydive state survives the boundary and hijacks the
      // next match (see Game.startMatch).
      game.airdrop?.cancel?.();
      game.clashAi?.voiceClient?.stopMic?.();
      game.paused = true;
      game.input.unlock();
      game.hud.banner(
        outcome,
        game.mode.teams ? `${game.mode.score[game.player.team]} \u2014 ${game.mode.score[1 - game.player.team]}` : '',
        4,
        outcome === 'VICTORY' ? 'ally' : outcome === 'DEFEAT' ? 'enemy' : ''
      );
      game.audio.ui(outcome === 'VICTORY' ? 'streak' : 'medal');
      // Credit the reward NOW. It used to be credited from the 2.5 s timer below, so reloading the
      // page during the death animation lost the reward entirely, and a new match started inside
      // that window was credited with the previous match's result.
      const payload = typeof result === 'string' ? { won: result } : (result || {});
      const gained = menu.creditMatchReward(payload);
      // A new match can start during the death animation. The stale timer must not tear it down.
      const endToken = {};
      game.matchEndToken = endToken;
      const waitMs = payload.autoLobby ? 1600 : 2500;
      setTimeout(() => {
        if (game.matchEndToken !== endToken) return;
        game.started = false;
        game.clashAi?.deactivate?.();
        game.airdrop?.cancel?.();
        game.mapLoot?.reset?.();
        game.zoneCircle?.stop?.();
        game.vehicles?.hideAll?.();
        game.hud.show(false);
        menu.showEnd(payload, gained);
      }, waitMs);
    };

    // Browsers suspend WebAudio after autoplay blocking, tab switches and some device interruptions.
    // Resume from real user gestures as well as menu actions so returning directly to the canvas is audible.
    const recoverAudio = () => {
      game.audio.init();
      void game.audio.resume();
    };
    addEventListener('pointerdown', recoverAudio, { capture: true, passive: true });
    addEventListener('keydown', recoverAudio, { capture: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void game.audio.resume(); });
    addEventListener('pageshow', () => { void game.audio.resume(); });

    // Pointer lock handling
    let hadActiveLock = false;
    game.input.onLockChange = (locked) => {
      menu.clickToPlay.style.display = 'none';
      if (locked) {
        hadActiveLock = true;
        if (game.started && game.paused && !menu.isOpen) {
          game.paused = false;
        }
      } else if (hadActiveLock && game.started && game.match.state === 'live' && !menu.isOpen) {
        if (game.input.touchActive) return;
        hadActiveLock = false;
        game.paused = true;
        menu.open(true);
      }
    };

    // The virtual cursor only exists while the pointer is locked and the match is live; if the browser
    // refuses to keep the lock (or the player exits it), the cursor falls back to the real OS arrow.
    game.input.onCursorChange = (active, reason) => {
      if (!active) { game.virtualCursor?.hide(); return; }
      const allowed = game.started && !game.paused && !menu.isOpen && game.match.state === 'live';
      if (!allowed || reason === 'blur' || reason === 'hidden') {
        // Also clear Input's held/toggled state; hiding only the DOM cursor would leave a sticky logical cursor.
        game.input.dismissCursor();
        game.virtualCursor?.hide();
        return;
      }
      game.virtualCursor?.show();
    };

    canvas.addEventListener('click', () => {
      if (game.input.touchActive) return;
      if (game.started) {
        if (game.paused && !menu.isOpen) game.paused = false;
        if (!game.input.locked) game.input.lock();
      }
    });

    // The HUD editor closes back into the match (or the lobby). Pointer lock is re-requested on the next
    // user gesture, because browsers refuse an immediate re-lock without one.
    hudEditor.onClose = () => {
      if (game.started) {
        game.paused = false;
        if (!game.input.locked && !game.input.touchActive) {
          // The browser may refuse an immediate re-lock (it needs a fresh user gesture), so the HUD shows
          // a "click to resume" prompt until the player clicks.
          game.hud?.setResumePrompt(true);
        }
      } else {
        menu.open(false);
      }
    };

    // "Click to resume": shown when the browser refused to re-acquire pointer lock without a fresh gesture.
    const resumeOnClick = () => {
      if (!game.hud?.root.querySelector('#resumePrompt')) return;
      if (game.hud.root.querySelector('#resumePrompt').style.display !== 'block') return;
      game.hud.setResumePrompt(false);
      if (game.started) { game.paused = false; if (!game.input.locked) game.input.lock(); }
    };
    document.addEventListener('mousedown', resumeOnClick, true);

    // Esc opens the pause menu with the normal OS cursor. The browser also exits pointer lock on Esc, which
    // fires `onLockChange`; this explicit handler makes the behaviour deterministic (and works even when the
    // virtual cursor is active, where the lock is still held).
    addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (game.hudEditor?.open) { game.hudEditor.hide(); return; }
      if (game.virtualCursor?.active) {
        // Esc dismisses the summoned cursor first; a second Esc opens the pause menu.
        game.input.dismissCursor();
        return;
      }
      if (!game.started) return;
      if (menu.isOpen) {
        // The pause menu is already up: Esc resumes the match.
        if (game.paused) { menu.close(); game.paused = false; if (!game.input.locked && !game.input.touchActive) game.input.lock(); }
        return;
      }
      game.paused = true;
      game.input.dismissCursor();
      game.input.unlock();
      menu.open(true);
    }, true);

    addEventListener('beforeunload', () => saveSettings(settings));

    let last = performance.now();
    const frameErrors = new Set();
    const frame = (now) => {
      requestAnimationFrame(frame);
      if (document.hidden) return;
      const raw = Math.max(0, (now - last) / 1000);
      const dt = window.__qaFixedDt ?? Math.min(0.05, Math.max(0.001, raw));
      last = now;
      try {
        game.touchControls?.update();
        game.update(dt);
      } catch (e) {
        const key = e?.message;
        if (!frameErrors.has(key)) {
          frameErrors.add(key);
          console.error(e);
        }
        game.input.endFrame();
      }
    };
    requestAnimationFrame(frame);

    // Dismiss only after a real frame has been drawn underneath the loader, so the reveal is never a black gap.
    await dismissLoader();
  }

  boot();
}