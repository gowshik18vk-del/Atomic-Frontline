/**
 * Clash Squad Voice Comms HUD Panel
 *
 * Compact multiplayer-style squad voice communication widget shown ONLY in Clash Squad mode.
 * Displays the four AI teammates, live voice activity, current speaker, mic mute/unmute,
 * voice enable/disable, volume control, connection status, and reconnect state.
 */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const CONN_LABELS = {
  standby: 'STANDBY',
  connecting: 'CONNECTING',
  online: 'ONLINE',
  offline: 'OFFLINE',
  error: 'ERROR',
  unconfigured: 'NO API KEY',
};

export class ClashSquadCommsUI {
  constructor(hudRoot, coordinator) {
    this.hudRoot = hudRoot;
    this.coordinator = coordinator;
    this.visible = false;

    const el = document.createElement('section');
    el.id = 'clashSquadComms';
    el.className = 'cs-comms';
    el.setAttribute('aria-label', 'Clash Squad Voice Comms');
    el.hidden = true;

    el.innerHTML = `
      <header class="cs-comms-head">
        <span class="cs-title">SQUAD COMMS</span>
        <span class="cs-conn" data-cs-conn="standby">
          <i class="cs-conn-dot"></i>
          <b data-cs-conn-label>STANDBY</b>
        </span>
      </header>

      <div class="cs-controls">
        <button type="button" class="cs-btn cs-btn-power" data-cs-toggle aria-pressed="false" title="Enable or disable Clash Squad AI voice">VOICE OFF</button>
        <button type="button" class="cs-btn cs-btn-mute" data-cs-mute aria-pressed="false" title="Mute or unmute microphone [K]">MIC [K]</button>
        <button type="button" class="cs-btn cs-btn-retry" data-cs-retry hidden title="Reconnect squad voice service">RETRY</button>
      </div>

      <div class="cs-meter-row">
        <span class="cs-vad-dot" data-cs-vad title="Voice activity"></span>
        <div class="cs-meter-track"><i data-cs-meter style="width:0%"></i></div>
        <label class="cs-vol-wrap" title="Teammate voice volume">
          <span>VOL</span>
          <input type="range" min="0" max="100" step="5" value="90" data-cs-volume aria-label="Squad voice volume" />
        </label>
      </div>

      <ul class="cs-roster" data-cs-roster></ul>

      <div class="cs-status-line" data-cs-status>VOICE READY · ENABLE TO TALK</div>
    `;

    this.el = el;
    this.hudRoot.appendChild(el);

    this._connEl = el.querySelector('[data-cs-conn]');
    this._connLabel = el.querySelector('[data-cs-conn-label]');
    this._toggleBtn = el.querySelector('[data-cs-toggle]');
    this._muteBtn = el.querySelector('[data-cs-mute]');
    this._retryBtn = el.querySelector('[data-cs-retry]');
    this._vadDot = el.querySelector('[data-cs-vad]');
    this._meterFill = el.querySelector('[data-cs-meter]');
    this._volInput = el.querySelector('[data-cs-volume]');
    this._rosterEl = el.querySelector('[data-cs-roster]');
    this._statusEl = el.querySelector('[data-cs-status]');

    // Stop pointer/mouse events from leaking to weapon trigger on the canvas.
    for (const evt of ['mousedown', 'pointerdown', 'click']) {
      el.addEventListener(evt, (e) => e.stopPropagation());
    }

    this._toggleBtn.addEventListener('click', () => {
      void this.coordinator?.toggleVoiceEnabled?.();
    });

    this._muteBtn.addEventListener('click', () => {
      void this.coordinator?.toggleMute?.();
    });

    this._retryBtn.addEventListener('click', () => {
      void this.coordinator?.retryConnection?.();
    });

    this._volInput.addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      this.coordinator?.setVolume?.(pct / 100);
    });

    this._lastRosterKey = '';
  }

  setVisible(visible) {
    this.visible = !!visible;
    this.el.hidden = !this.visible;
  }

  setMicLevel(level) {
    if (!this.visible || !this._meterFill) return;
    const pct = Math.max(0, Math.min(100, Math.round(Number(level || 0) * 100)));
    this._meterFill.style.width = `${pct}%`;
  }

  renderState(snap) {
    if (!snap) return;

    const conn = snap.connectionState || 'standby';
    this._connEl.dataset.csConn = conn;
    this._connLabel.textContent = CONN_LABELS[conn] || 'STANDBY';

    this._toggleBtn.textContent = snap.voiceEnabled ? 'VOICE ON' : 'VOICE OFF';
    this._toggleBtn.classList.toggle('is-on', !!snap.voiceEnabled);
    this._toggleBtn.setAttribute('aria-pressed', snap.voiceEnabled ? 'true' : 'false');

    this._muteBtn.disabled = !snap.voiceEnabled;
    this._muteBtn.textContent = !snap.voiceEnabled
      ? 'MIC [K]'
      : snap.muted
        ? 'MUTED [K]'
        : 'MIC LIVE [K]';
    this._muteBtn.classList.toggle('is-muted', !!snap.voiceEnabled && !!snap.muted);
    this._muteBtn.classList.toggle('is-live', !!snap.voiceEnabled && !snap.muted);
    this._muteBtn.setAttribute('aria-pressed', snap.muted ? 'true' : 'false');

    const showRetry = conn === 'offline' || conn === 'error';
    this._retryBtn.hidden = !showRetry;

    this._vadDot.classList.toggle('is-active', !!snap.playerSpeechActive && !snap.muted);
    this._vadDot.classList.toggle('is-muted', !!snap.muted);

    const volPct = Math.round((snap.voiceVolume ?? 0.9) * 100);
    if (document.activeElement !== this._volInput) {
      this._volInput.value = String(volPct);
    }

    const rosterKey = (snap.teammates || [])
      .map((t) => `${t.id}:${t.name}:${t.alive ? 1 : 0}:${t.speaking ? 1 : 0}:${t.thinking ? 1 : 0}:${t.order || ''}`)
      .join('|');

    if (rosterKey !== this._lastRosterKey) {
      this._lastRosterKey = rosterKey;
      this._rosterEl.innerHTML = (snap.teammates || [])
        .map((t) => {
          const stateCls = t.speaking ? 'is-speaking' : t.thinking ? 'is-thinking' : t.alive ? 'is-alive' : 'is-down';
          const orderLabel = t.order ? String(t.order).toUpperCase() : '';
          const tag = t.speaking ? 'SPEAKING' : t.thinking ? 'COPY' : !t.alive ? 'DOWN' : (orderLabel || 'READY');
          return `
            <li class="cs-mate ${stateCls}" data-mate-id="${esc(t.id)}">
              <span class="cs-mate-dot"></span>
              <span class="cs-mate-name">${esc(t.name)}</span>
              <span class="cs-mate-eq" aria-hidden="true"><i></i><i></i><i></i></span>
              <span class="cs-mate-tag">${tag}</span>
            </li>
          `;
        })
        .join('');
    }

    const lineText = snap.speakingTeammateId && snap.lastCaption
      ? snap.lastCaption
      : snap.statusMessage || 'VOICE READY';
    this._statusEl.textContent = lineText;
    this._statusEl.classList.toggle('is-error', conn === 'error' || conn === 'offline' || conn === 'unconfigured');
  }
}
