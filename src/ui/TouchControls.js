import { detectDevice, getEffectiveDevice, isTouchPrimary } from '../core/Device.js';

/**
 * Mobile touch controls for phones & tablets in browser:
 * - Left thumbstick: dynamic/fixed virtual joystick for movement (analogue) + sprint threshold
 * - Right screen swipe: responsive camera look / aim (yaw & pitch)
 * - Touch action buttons: Fire, Aim (ADS), Jump/Vault, Crouch/Slide, Reload, Weapon Swap,
 *   Interact/Loot, Map, Medkit, Grenade, Pause
 */
export class TouchControls {
  constructor(game) {
    this.game = game;
    this.input = game.input;
    this.active = false;
    this.device = getEffectiveDevice(detectDevice());
    this.isTouchDevice = isTouchPrimary(this.device);
    /** Set by the HUD while a modal (Clash shop / loot drawer / map) owns the screen. */
    this.suppressed = false;
    this.lookTouchId = null;
    this.lastLookX = 0;
    this.lastLookY = 0;
    this.touchSensitivity = 1.85;

    // Joystick state
    this.stickTouchId = null;
    this.stickOriginX = 0;
    this.stickOriginY = 0;
    this.stickMaxDist = 48; // max radius in px

    this.el = null;
    this._initDom();
    this._bindEvents();

    if (this.isTouchDevice) {
      this.input.touchActive = true;
    }
  }

  refreshDeviceProfile() {
    this.device = getEffectiveDevice(detectDevice());
    this.isTouchDevice = isTouchPrimary(this.device);
    this.input.touchActive = this.isTouchDevice;
    if (this.el && !this.isTouchDevice) {
      this.el.style.display = 'none';
      this.active = false;
    } else if (this.el && this.isTouchDevice && this.game?.started && !this.game?.paused && !this.suppressed) {
      this.el.style.display = 'block';
      this.active = true;
    }
  }

  _initDom() {
    const wrap = document.createElement('div');
    wrap.id = 'touchControls';
    wrap.style.display = 'none';
    const ICONS = {
      fire: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/><path d="M12 2.5v4.2M12 17.3v4.2M2.5 12h4.2M17.3 12h4.2"/><circle cx="12" cy="12" r="7.4"/></svg>',
      crouch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="5" r="2"/><path d="M4.5 13.5c1.2-2.2 3-3.4 5-3.4 1.4 0 2.6.5 3.5 1.4l3 3 3.5-2"/><path d="M9.5 21l2.6-4.2 3.4 1.4 2.6 2.8"/><path d="M4 21l2.5-4.5"/></svg>',
      jump: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="4.6" r="2.1"/><path d="M12 8v6"/><path d="M8.5 11.5 12 7.5l3.5 4"/><path d="M7 14.5c1.6 1 3.2 1.5 5 1.5s3.4-.5 5-1.5"/><path d="M8.5 20l3.5-3 3.5 3"/></svg>',
      aim: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><path d="M12 2v3.4M12 18.6V22M2 12h3.4M18.6 12H22"/></svg>',
      reload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 3v5h-5"/></svg>',
      grenade: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="14" r="6.5"/><path d="M9.5 7.5V5h5v2.5"/><path d="M12 5V2.6l2.6.8"/></svg>',
      medkit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6.5" width="18" height="13" rx="2"/><path d="M9 6.5V4.8A1.3 1.3 0 0 1 10.3 3.5h3.4A1.3 1.3 0 0 1 15 4.8v1.7"/><path d="M12 10.2v5.6M9.2 13h5.6"/></svg>',
      loot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 11.5V5.2a1.4 1.4 0 0 1 2.8 0v4.6"/><path d="M10.3 9.4V4a1.4 1.4 0 0 1 2.8 0v5.4"/><path d="M13.1 9.6V5.4a1.4 1.4 0 0 1 2.8 0V13"/><path d="M15.9 11.4c.6-1 1.8-1.2 2.5-.5.6.6.5 1.4.2 2.2l-2.2 5A4.6 4.6 0 0 1 12.1 21h-1.8a4.5 4.5 0 0 1-3.9-2.3L4 14.4c-.5-.9-.2-1.9.7-2.3.8-.4 1.7-.1 2.2.7l.6 1"/></svg>',
      map: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4 3.8 6v14L9 18l6 2 5.2-2V4L15 6 9 4Z"/><path d="M9 4v14M15 6v14"/></svg>',
      swap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16.5 3.5 20 7l-3.5 3.5"/><path d="M20 7H8.5A4.5 4.5 0 0 0 4 11.5"/><path d="M7.5 20.5 4 17l3.5-3.5"/><path d="M4 17h11.5A4.5 4.5 0 0 0 20 12.5"/></svg>',
      pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="5" width="3.4" height="14" rx="1"/><rect x="13.6" y="5" width="3.4" height="14" rx="1"/></svg>',
      mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3"/></svg>',
    };
    const btn = (cls, id, icon, label) => `<button class="touch-btn ${cls}" id="${id}" aria-label="${label}"><span class="touch-ico">${icon}</span></button>`;
    wrap.innerHTML = `
      <div class="touch-zone-left" id="touchJoyZone">
        <div class="touch-joy-base" id="touchJoyBase">
          <div class="touch-joy-knob" id="touchJoyKnob"></div>
        </div>
      </div>
      <div class="touch-zone-right" id="touchLookZone"></div>
      <div class="touch-btns">
        ${btn('pause', 'touchPause', ICONS.pause, 'Pause Menu')}
        ${btn('mic-toggle', 'touchMic', ICONS.mic, 'Toggle Voice Mic')}
        <div class="touch-actions" role="group" aria-label="Combat controls">
          ${btn('map', 'touchMap', ICONS.map, 'Tactical Map')}
          ${btn('swap', 'touchSwap', ICONS.swap, 'Switch Weapon')}
          ${btn('jump', 'touchJump', ICONS.jump, 'Jump / Vault')}
          ${btn('grenade', 'touchGrenade', ICONS.grenade, 'Cook Grenade')}
          ${btn('aim', 'touchAim', ICONS.aim, 'Aim Down Sights')}
          ${btn('fire', 'touchFire', ICONS.fire, 'Fire Weapon')}
          ${btn('medkit', 'touchMedkit', ICONS.medkit, 'Use Medkit')}
          ${btn('reload', 'touchReload', ICONS.reload, 'Reload')}
          ${btn('interact', 'touchInteract', ICONS.loot, 'Interact / Loot')}
          ${btn('crouch', 'touchCrouch', ICONS.crouch, 'Crouch / Slide')}
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    this.el = wrap;
    this.joyBase = wrap.querySelector('#touchJoyBase');
    this.joyKnob = wrap.querySelector('#touchJoyKnob');
    this.joyZone = wrap.querySelector('#touchJoyZone');
    this.lookZone = wrap.querySelector('#touchLookZone');
  }

  _bindEvents() {
    const input = this.input;
    const game = this.game;

    // Detect first touch anywhere to enable mobile mode
    window.addEventListener('touchstart', () => {
      this.input.touchActive = true;
      this.isTouchDevice = true;
    }, { passive: true, once: true });

    // Prevent gestures like double-tap zoom or pinch
    this.el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    this.el.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

    // --- Left joystick (Movement) ---
    this.joyZone.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (this.stickTouchId !== null) return;
      const t = e.changedTouches[0];
      this.stickTouchId = t.identifier;
      const rect = this.joyZone.getBoundingClientRect();
      this.stickOriginX = t.clientX;
      this.stickOriginY = t.clientY;
      this.joyBase.style.left = `${t.clientX - rect.left}px`;
      this.joyBase.style.top = `${t.clientY - rect.top}px`;
      this.joyBase.classList.add('active');
      this.joyKnob.style.transform = 'translate(-50%, -50%)';
    }, { passive: false });

    const handleJoyMove = (e) => {
      if (this.stickTouchId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        if (t.identifier === this.stickTouchId) {
          e.preventDefault();
          let dx = t.clientX - this.stickOriginX;
          let dy = t.clientY - this.stickOriginY;
          const dist = Math.hypot(dx, dy);
          if (dist > this.stickMaxDist) {
            dx = (dx / dist) * this.stickMaxDist;
            dy = (dy / dist) * this.stickMaxDist;
          }
          this.joyKnob.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;

          const normX = dx / this.stickMaxDist;
          const normY = dy / this.stickMaxDist;

          // Analogue vector for the player controller (forward = -dy).
          const mag = Math.min(1, Math.hypot(normX, normY));
          const dead = mag < 0.12 ? 0 : mag;
          if (dead > 0) {
            this.input.touchMove.x = (normX / mag) * dead;
            this.input.touchMove.y = (-normY / mag) * dead;
          } else {
            this.input.touchMove.x = 0;
            this.input.touchMove.y = 0;
          }

          // Virtual keys kept for sprint + anything that still reads digital movement.
          this._setKey('KeyW', normY < -0.28);
          this._setKey('KeyS', normY > 0.28);
          this._setKey('KeyA', normX < -0.28);
          this._setKey('KeyD', normX > 0.28);
          // Push forward past 70% threshold automatically triggers sprint
          this._setKey('ShiftLeft', normY < -0.72);
          break;
        }
      }
    };

    const handleJoyEnd = (e) => {
      if (this.stickTouchId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === this.stickTouchId) {
          this.stickTouchId = null;
          this.joyBase.classList.remove('active');
          this.joyKnob.style.transform = 'translate(-50%, -50%)';
          this._setKey('KeyW', false);
          this._setKey('KeyS', false);
          this._setKey('KeyA', false);
          this._setKey('KeyD', false);
          this._setKey('ShiftLeft', false);
          this.input.touchMove.x = 0;
          this.input.touchMove.y = 0;
          break;
        }
      }
    };

    this.joyZone.addEventListener('touchmove', handleJoyMove, { passive: false });
    this.joyZone.addEventListener('touchend', handleJoyEnd, { passive: false });
    this.joyZone.addEventListener('touchcancel', handleJoyEnd, { passive: false });

    // --- Right zone (Swipe to Look / Aim) ---
    this.lookZone.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (this.lookTouchId !== null) return;
      const t = e.changedTouches[0];
      this.lookTouchId = t.identifier;
      this.lastLookX = t.clientX;
      this.lastLookY = t.clientY;
    }, { passive: false });

    this.lookZone.addEventListener('touchmove', (e) => {
      if (this.lookTouchId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        if (t.identifier === this.lookTouchId) {
          e.preventDefault();
          const dx = (t.clientX - this.lastLookX) * this.touchSensitivity;
          const dy = (t.clientY - this.lastLookY) * this.touchSensitivity;
          this.lastLookX = t.clientX;
          this.lastLookY = t.clientY;

          input.mouseDX += dx;
          input.mouseDY += dy;
          break;
        }
      }
    }, { passive: false });

    const handleLookEnd = (e) => {
      if (this.lookTouchId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === this.lookTouchId) {
          this.lookTouchId = null;
          break;
        }
      }
    };
    this.lookZone.addEventListener('touchend', handleLookEnd, { passive: false });
    this.lookZone.addEventListener('touchcancel', handleLookEnd, { passive: false });

    // --- Action buttons helper ---
    const bindBtn = (id, onDown, onUp) => {
      const btn = this.el.querySelector(id);
      if (!btn) return;
      btn.addEventListener('touchstart', (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.classList.add('pressed');
        onDown();
      }, { passive: false });
      const up = (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.classList.remove('pressed');
        onUp?.();
      };
      btn.addEventListener('touchend', up, { passive: false });
      btn.addEventListener('touchcancel', up, { passive: false });
    };

    // Fire button (hold to auto-fire + drag to aim while firing)
    let fireTouchId = null;
    let lastFireX = 0, lastFireY = 0;
    const fireBtn = this.el.querySelector('#touchFire');
    if (fireBtn) {
      fireBtn.addEventListener('touchstart', (e) => {
        e.preventDefault();
        e.stopPropagation();
        fireBtn.classList.add('pressed');
        const t = e.changedTouches[0];
        fireTouchId = t.identifier;
        lastFireX = t.clientX;
        lastFireY = t.clientY;
        input._press('Mouse0');
      }, { passive: false });
      fireBtn.addEventListener('touchmove', (e) => {
        if (fireTouchId === null) return;
        for (let i = 0; i < e.changedTouches.length; i++) {
          const t = e.changedTouches[i];
          if (t.identifier === fireTouchId) {
            e.preventDefault();
            const dx = (t.clientX - lastFireX) * this.touchSensitivity;
            const dy = (t.clientY - lastFireY) * this.touchSensitivity;
            lastFireX = t.clientX;
            lastFireY = t.clientY;
            input.mouseDX += dx;
            input.mouseDY += dy;
            break;
          }
        }
      }, { passive: false });
      const fireUp = (e) => {
        if (fireTouchId === null) return;
        for (let i = 0; i < e.changedTouches.length; i++) {
          if (e.changedTouches[i].identifier === fireTouchId) {
            e.preventDefault();
            e.stopPropagation();
            fireBtn.classList.remove('pressed');
            input._release('Mouse0');
            fireTouchId = null;
            break;
          }
        }
      };
      fireBtn.addEventListener('touchend', fireUp, { passive: false });
      fireBtn.addEventListener('touchcancel', fireUp, { passive: false });
    }

    // Aim / ADS button (toggle ADS)
    let adsActive = false;
    bindBtn('#touchAim', () => {
      adsActive = !adsActive;
      if (adsActive) {
        input._press('Mouse2');
        this.el.querySelector('#touchAim')?.classList.add('active');
      } else {
        input._release('Mouse2');
        this.el.querySelector('#touchAim')?.classList.remove('active');
      }
    });

    // Jump / Vault
    bindBtn('#touchJump', () => {
      input._press('Space');
    }, () => {
      input._release('Space');
    });

    // Crouch / Slide
    bindBtn('#touchCrouch', () => {
      input._press('KeyC');
    }, () => {
      input._release('KeyC');
    });

    // Reload
    bindBtn('#touchReload', () => {
      input._press('KeyR');
    }, () => {
      input._release('KeyR');
    });

    // Weapon swap
    bindBtn('#touchSwap', () => {
      if (game.slot === 0) {
        game.switchSlot(1);
      } else {
        game.switchSlot(0);
      }
    });

    // Interact / loot (F). Without this a phone player could not pick up weapons, ammo or open crates.
    bindBtn('#touchInteract', () => this._tap('KeyF'));

    // Field medkit (H)
    bindBtn('#touchMedkit', () => this._tap('KeyH'));

    // Tactical map (M) — call the HUD directly so it opens even between frames.
    bindBtn('#touchMap', () => game.hud?.toggleTacticalMap?.());

    // Frag grenade: press cooks, release throws (matches the keyboard binding).
    bindBtn('#touchGrenade', () => {
      input._press('KeyG');
    }, () => {
      input._release('KeyG');
    });

    // Pause menu button
    bindBtn('#touchPause', () => {
      if (game.started && !game.menu?.isOpen) {
        game.paused = true;
        game.menu?.open(true);
      }
    });

    // Microphone toggle button
    bindBtn('#touchMic', () => {
      if (game.mode?.clashSquad && game.clashAi?.active) {
        void game.clashAi.toggleMute().then((unmuted) => {
          this.el.querySelector('#touchMic')?.classList.toggle('active', !!unmuted);
        });
        return;
      }
      game.multiplayer?.voice?.();
      setTimeout(() => {
        const on = !!game.multiplayer?.mic;
        this.el.querySelector('#touchMic')?.classList.toggle('active', on);
      }, 300);
    });
  }

  /** Press + release in one frame: `justPressed` still sees the edge, `is` does not stay stuck. */
  _tap(code) {
    this.input._press(code);
    this.input._release(code);
  }

  /** Called by the HUD when a modal owns the screen (shop / loot / map). Hides and releases touches. */
  setSuppressed(on) {
    const next = !!on;
    if (this.suppressed === next) return;
    this.suppressed = next;
    if (next) this._resetTouches();
    this.update();
  }

  _resetTouches() {
    this.stickTouchId = null;
    this.lookTouchId = null;
    this.joyBase?.classList.remove('active');
    if (this.joyKnob) this.joyKnob.style.transform = 'translate(-50%, -50%)';
    this._setKey('KeyW', false);
    this._setKey('KeyS', false);
    this._setKey('KeyA', false);
    this._setKey('KeyD', false);
    this._setKey('ShiftLeft', false);
    this._setKey('Mouse0', false);
    this._setKey('Mouse2', false);
    if (this.input.touchMove) { this.input.touchMove.x = 0; this.input.touchMove.y = 0; }
  }

  _setKey(code, active) {
    if (active) {
      if (!this.input.down.has(code)) this.input._press(code);
    } else {
      if (this.input.down.has(code)) this.input._release(code);
    }
  }

  update() {
    const modal = !!this.game.hud?.modalOpen?.();
    const shouldShow = this.isTouchDevice && this.game.started && !this.game.paused
      && !this.game.menu?.isOpen && !this.suppressed && !modal;
    if (this.active !== shouldShow) {
      this.active = shouldShow;
      this.el.style.display = shouldShow ? 'block' : 'none';
      if (!shouldShow) this._resetTouches();
    }
  }
}
