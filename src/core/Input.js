// Keyboard / mouse input with pointer lock, rebindable actions and per-frame edge detection.

export const DEFAULT_BINDINGS = {
  forward: ['KeyW', 'ArrowUp'],
  back: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  jump: ['Space'],
  sprint: ['ShiftLeft'],
  crouch: ['KeyC', 'ControlLeft'],
  reload: ['KeyR'],
  interact: ['KeyF'],
  medkit: ['Digit4', 'KeyH'],
  bandage: ['Digit5', 'KeyJ'],
  armor: ['Digit6'],
  map: ['KeyM'],
  fireMode: ['KeyB'],
  melee: ['KeyV'],
  grenade: ['KeyG'],
  leanLeft: ['KeyQ'],
  leanRight: ['KeyE'],
  slot1: ['Digit1'],
  slot2: ['Digit2'],
  slot3: ['Digit3'],
  inspect: ['KeyI'],
  scoreboard: ['Tab'],
  gunsmith: ['KeyT'],
  laser: ['KeyL'],
  clashVoice: ['KeyK'],
  fire: ['Mouse0'],
  aim: ['Mouse2'],
};

/** Default summon key for the in-match virtual cursor. Left Alt is used because it is not bound to any
 *  browser menu on desktop Chrome/Edge/Firefox and does not steal focus from the canvas. */
export const DEFAULT_CURSOR_KEY = 'AltLeft';

export class Input {
  constructor(element) {
    this.element = element;
    this.bindings = structuredClone(DEFAULT_BINDINGS);
    this.down = new Set();
    this.pressed = new Set();
    this.released = new Set();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
    this.locked = false;
    this.enabled = true;
    this.touchActive = false;
    /** Analogue stick vector from TouchControls: x = strafe (right +), y = forward (+). */
    this.touchMove = { x: 0, y: 0 };
    this.onLockChange = null;

    // ---------------------------------------------------------------- cursor summon
    // 'hold'   : the key must be held down for the cursor to be visible.
    // 'toggle' : a press flips the cursor on/off.
    this.cursorMode = 'hold';
    this.cursorKey = DEFAULT_CURSOR_KEY;
    /** True while the in-match virtual cursor is summoned (either by hold or toggle). */
    this.cursorActive = false;
    /** Set when the cursor was toggled ON and must stay until toggled OFF. */
    this._cursorToggled = false;
    /** Set while the summon key is physically held down (hold mode). */
    this._cursorHeld = false;
    /** Forced by an in-match modal (Clash shop, loot drawer, tactical map). */
    this._cursorForced = false;
    /** Fired when the cursor visibility changes: (active, reason). */
    this.onCursorChange = null;
    /** Fired when the summon key is pressed in toggle mode (for UI feedback). */
    this.onCursorToggle = null;

    // Capture before menu/UI handlers so focused controls cannot swallow gameplay keys.
    addEventListener('keydown', (e) => {
      // Only hijack Tab/Space during gameplay (pointer locked). In menus Tab must keep normal focus navigation;
      // the old code blocked Tab globally, breaking keyboard access to the UI.
      if (this.locked && (e.code === 'Tab' || e.code === 'Space')) e.preventDefault();
      // The cursor summon key must never reach the OS/browser (Alt can focus the browser menu bar and Space can
      // scroll), so it is swallowed whenever it is pressed.
      if (e.code === this.cursorKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        this._cursorHeld = true;
        if (this.cursorMode === 'toggle') {
          this._cursorToggled = !this._cursorToggled;
          this._applyCursorState('toggle');
          this.onCursorToggle?.(this._cursorToggled);
        } else {
          this._applyCursorState('hold');
        }
        this._press(e.code);
        return;
      }
      if (!this.enabled || e.repeat) return;
      this._press(e.code);
    }, { capture: true });
    addEventListener('keyup', (e) => {
      if (e.code === this.cursorKey) {
        e.preventDefault();
        this._cursorHeld = false;
        if (this.cursorMode === 'hold') this._applyCursorState('hold');
      }
      this._release(e.code);
    }, { capture: true });
    element.addEventListener('mousedown', (e) => {
      if (!this.enabled) return;
      // Keep trigger input responsive when pointer lock is denied or still being acquired.
      this._press('Mouse' + e.button);
    });
    addEventListener('mouseup', (e) => this._release('Mouse' + e.button));
    addEventListener('contextmenu', (e) => e.preventDefault());
    addEventListener('wheel', (e) => { if (this.locked) this.wheel += Math.sign(e.deltaY); }, { passive: true });
    addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      // Guard against the occasional huge spike some browsers report on lock.
      if (Math.abs(e.movementX) > 600 || Math.abs(e.movementY) > 600) return;
      this.mouseDX += e.movementX;
      this.mouseDY += e.movementY;
    });
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === element;
      if (!this.locked && !this.touchActive) this.clear();
      this.onLockChange?.(this.locked);
    });
    addEventListener('blur', () => {
      if (!this.touchActive) this.clear();
      // Losing focus (alt-tab, task switch, another window) must never leave the cursor summoned or keys stuck.
      this._cursorHeld = false;
      this._cursorToggled = false;
      this._applyCursorState('blur');
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (!this.touchActive) this.clear();
        this._cursorHeld = false;
        this._cursorToggled = false;
        this._applyCursorState('hidden');
      }
    });
    // A fullscreen change re-creates the pointer-lock target in some browsers; reset transient state so the
    // match never resumes with a spinning camera or a stuck mouse button.
    document.addEventListener('fullscreenchange', () => {
      if (!this.touchActive) this.clear();
      this._cursorHeld = false;
      if (this.cursorMode === 'hold') this._applyCursorState('fullscreen');
    });
  }

  /** Configure the cursor summon behaviour from persisted settings. */
  setCursorMode(mode) { this.cursorMode = mode === 'toggle' ? 'toggle' : 'hold'; }
  setCursorKey(code) {
    if (!code) return;
    // Releasing the old key first avoids a stuck cursor when the binding changes mid-match.
    this._cursorHeld = false;
    this.cursorKey = code;
    if (this.cursorMode === 'hold') this._applyCursorState('rebind');
  }

  /** Recompute the effective cursor state from the current mode + key state. */
  _applyCursorState(reason) {
    const active = this.cursorMode === 'toggle'
      ? (this._cursorToggled || this._cursorForced)
      : (this._cursorHeld || this._cursorForced);
    if (active === this.cursorActive) return;
    this.cursorActive = active;
    this.onCursorChange?.(active, reason);
  }

  /**
   * Force the in-match cursor on/off while a HUD modal is open. Unlike the Alt binding this works
   * in both cursor modes, so a desktop player can always click the Clash shop / loot drawer / map
   * without the camera swinging around. Touch devices are ignored: their real touch input is used.
   */
  setUICursor(on, reason = 'hud-modal') {
    // Touch devices use real touch input; a synthetic mouse cursor would only cover the panel.
    if (this.touchActive) return;
    const next = !!on;
    if (this._cursorForced === next) return;
    this._cursorForced = next;
    this._applyCursorState(reason);
  }

  /** Force the cursor off (match ended, menu opened, editor closed…). */
  dismissCursor() {
    this._cursorHeld = false;
    this._cursorToggled = false;
    this._cursorForced = false;
    this._applyCursorState('dismiss');
  }

  lock() {
    let p = null;
    try { p = this.element.requestPointerLock?.({ unadjustedMovement: true }); }
    catch { return; } // no user gesture / document not eligible
    // Fall back when raw input isn't supported. The retry can also be rejected (e.g. an embedded/iframe document
    // where pointer lock is not allowed); swallow it so it never surfaces as an uncaught promise rejection.
    // Keyboard movement does not depend on pointer lock, so the match stays playable.
    if (p && p.catch) {
      p.catch(() => {
        try {
          const retry = this.element.requestPointerLock?.();
          if (retry && retry.catch) retry.catch(() => {});
        } catch { /* pointer lock unavailable in this document */ }
      });
    }
  }

  unlock() { document.exitPointerLock?.(); }

  press(code) { this._press(code); }
  release(code) { this._release(code); }
  _press(code) {
    if (!this.down.has(code)) this.pressed.add(code);
    this.down.add(code);
  }

  _release(code) {
    if (this.down.has(code)) this.released.add(code);
    this.down.delete(code);
  }

  clear() {
    for (const c of this.down) this.released.add(c);
    this.down.clear();
    this.touchMove.x = 0;
    this.touchMove.y = 0;
  }

  is(action) { return this.bindings[action]?.some((c) => this.down.has(c)) ?? false; }
  justPressed(action) { return this.bindings[action]?.some((c) => this.pressed.has(c)) ?? false; }
  justReleased(action) { return this.bindings[action]?.some((c) => this.released.has(c)) ?? false; }

  consumeMouse() {
    const d = { x: this.mouseDX, y: this.mouseDY, wheel: this.wheel };
    this.mouseDX = this.mouseDY = this.wheel = 0;
    return d;
  }

  endFrame() {
    this.pressed.clear();
    this.released.clear();
  }
}
