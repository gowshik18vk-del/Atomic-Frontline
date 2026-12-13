import * as THREE from 'three';
import { WEAPONS, ATTACHMENTS, SLOTS, PRIMARY_LIST, SECONDARY_LIST, computeStats } from '../game/weapons/WeaponDefs.js';
import { GunModels } from '../game/weapons/GunModels.js';
import { DIFFICULTY } from '../game/bots/Bot.js';
import { MEDALS, medalSvg } from './HUD.js';
import { runBenchmark } from '../render/Benchmark.js';
import { auth, AVATARS, checkNicknameAvailable, createPlayerProfile, createPlayerProfileSafe, endSession, firebaseConfigured, firebaseCredentialError, loadPlayerProfile, prepareAuth, saveLoginTime, savePlayerProgress, savePlayerSettings, startProviderSignIn, watchAuth } from '../auth/firebase.js';
import { applyWeaponSkin, EVENT_COSMETICS, EVENT_MISSIONS, EVENT_OUTFITS, EVENT_SKINS, EVENT_SPIN_COST, EVENT_WHEEL_SECTORS, PASS_REWARDS, PASS_TIERS, Progression } from '../game/Progression.js';
import { FriendsService, PresenceService, RoomService, SquadService } from '../services/firebaseServices.js';
import { HudLayoutService } from '../services/hudLayoutService.js';
import { LOBBY_CONFIG, WEEKLY_EVENT, isBattleRoyaleMap } from '../config/lobby.js';
import { ICONS } from './Icons.js';
import { detectDevice, getSavedDeviceChoice } from '../core/Device.js';

const isNativeGameShell = () => !!(
  window.atomicDesktop?.isDesktop ||
  (window.Capacitor?.isNativePlatform?.() && window.Capacitor?.getPlatform?.() === 'android')
);

const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function formatCurrency(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || isNaN(n)) return '0';
  return Math.floor(Math.max(0, n)).toLocaleString('en-US');
}

export const DEFAULT_SETTINGS = {
  sensitivity: 1.6, adsSensMult: 1.0, invertY: false, fov: 100, viewmodelFov: 52, quality: 2, renderScale: 1,
  volume: 0.8, fpsCounter: true, dynamicRes: true, crosshairColor: '#ffffff', holdCrouch: false, toggleAds: false, reduceMotion: false,
  botDifficulty: 'regular', botCount: 4, botCountAuto: true, godMode: false,
  cursorMode: 'hold', cursorKey: 'AltLeft', cursorSensitivity: 1, cursorSize: 1,
  fxQuality: 2, fxQualityAuto: true, fxIntensity: 1, fxTracers: true, fxMuzzle: true, fxCasings: true, fxShake: true,
  fxTeamColors: false, fxNearMiss: true,
  qualityAuto: true,
  upscaling: 'off', upscalingAuto: true, sharpness: 0.8, adaptiveQuality: true, adaptiveLevel: 0,
  loadout: { primary: 'm4', secondary: 'p226', attachments: {} },
  career: { xp: 0, matches: 0, wins: 0, kills: 0, deaths: 0, score: 0, gold: 25000 },
};

export const CURSOR_KEYS = [
  { code: 'AltLeft', label: 'LEFT ALT' }, { code: 'AltRight', label: 'RIGHT ALT' },
  { code: 'ShiftLeft', label: 'LEFT SHIFT' }, { code: 'ShiftRight', label: 'RIGHT SHIFT' },
  { code: 'ControlLeft', label: 'LEFT CTRL' }, { code: 'ControlRight', label: 'RIGHT CTRL' },
  { code: 'KeyC', label: 'C' }, { code: 'KeyV', label: 'V' }, { code: 'KeyX', label: 'X' },
  { code: 'KeyZ', label: 'Z' }, { code: 'KeyQ', label: 'Q' }, { code: 'KeyE', label: 'E' },
  { code: 'Backquote', label: 'TILDE' }, { code: 'CapsLock', label: 'CAPS LOCK' },
  { code: 'F1', label: 'F1' }, { code: 'F2', label: 'F2' },
];

export function loadSettings() {
  // Phones default the always-on FPS readout off: it is a developer/benchmark readout that sits over
  // the quick-slot bar and the touch thumb zones. The setting still works if the player turns it on.
  const mobileDefault = detectDevice().mobile;
  try {
    const raw = localStorage.getItem('atomicfrontline.settings');
    if (raw) {
      const s = JSON.parse(raw);
      const merged = {
        ...structuredClone(DEFAULT_SETTINGS), ...s,
        loadout: { ...DEFAULT_SETTINGS.loadout, ...(s.loadout || {}) },
        career: { score: 0, gold: 25000, ...DEFAULT_SETTINGS.career, ...(s.career || {}) },
      };
      delete merged.perspective;
      if (s.fpsCounter === undefined && mobileDefault) merged.fpsCounter = false;
      if (s.botCountAuto === undefined) merged.botCountAuto = true;
      if (!WEAPONS[merged.loadout.primary]) merged.loadout.primary = 'm4';
      if (!WEAPONS[merged.loadout.secondary]) merged.loadout.secondary = 'p226';
      if (merged.cursorMode !== 'toggle') merged.cursorMode = 'hold';
      if (!CURSOR_KEYS.some((k) => k.code === merged.cursorKey)) merged.cursorKey = 'AltLeft';
      merged.cursorSensitivity = Math.min(3, Math.max(0.25, Number(merged.cursorSensitivity) || 1));
      merged.cursorSize = Math.min(2, Math.max(0.5, Number(merged.cursorSize) || 1));
      return merged;
    }
  } catch { /* ignore */ }
  const fresh = structuredClone(DEFAULT_SETTINGS);
  if (mobileDefault) fresh.fpsCounter = false;
  return fresh;
}

export function saveSettings(s) {
  try { localStorage.setItem('atomicfrontline.settings', JSON.stringify(s)); } catch { /* ignore */ }
}

export function levelInfo(xp) {
  let lvl = 1, need = 1200, acc = 0;
  while (xp >= acc + need && lvl < 99) { acc += need; lvl++; need = Math.round(need * 1.12); }
  return { lvl, into: xp - acc, need, frac: (xp - acc) / need };
}
const RANKS = ['RECRUIT', 'PRIVATE', 'SPECIALIST', 'CORPORAL', 'SERGEANT', 'STAFF SGT', 'LIEUTENANT', 'CAPTAIN', 'MAJOR', 'COLONEL', 'COMMANDER'];
const rankName = (lvl) => RANKS[Math.min(RANKS.length - 1, Math.floor((lvl - 1) / 3))];

export class Menu {
  constructor(game) {
    this.game = game;
    this.s = game.settings;
    this.progression = new Progression(game);
    this.game.progression = this.progression;
    this.game.matchRuby = 0;
    this.operatorProfile = null;
    this.authBusy = false;
    this.authState = firebaseConfigured ? 'initializing' : 'unauthenticated';
    this.authMessage = firebaseConfigured ? 'CHECKING OPERATOR SESSION…' : 'FIREBASE SETUP REQUIRED TO ENABLE PLAYER ACCOUNTS';
    this.authUser = null;
    this.authToken = '';
    this._loadingUid = null;
    this.selectedAvatar = AVATARS[0].id;
    this.eventNotice = '';
    this.eventsTab = 'draw';
    this.eventCategory = 'all';
    this.selectedEventId = 'operation-shadow-strike';
    this.eventSpinActive = false;
    this._isSpinning = false;
    this.eventWheelRotation = 0;
    this._wheelCurrentRotation = 0;
    this.eventSpinResult = null;
    this._eventCountdownTimer = null;
    this._authUnsubscribe = null;
    this.cloudFriends = [];
    this.presenceByUid = {};
    this._friendPresenceUnsubs = new Map();
    this.friendRequests = [];
    this.squadInvites = [];
    this.squadState = null;
    this._socialUnsubscribe = null;
    this._presenceUnsubscribe = null;
    this._squadUnsubscribe = null;
    this.socialNotice = '';
    this.activeDrawer = null; // 'squad' | 'friends' | 'mode' | null
    this.pendingPrivateRoomCode = new URLSearchParams(location.search).get('room')?.trim() || '';
    const requestedMode = (new URLSearchParams(location.search).get('mode') || '').trim().toLowerCase();
    if (requestedMode === 'strike-squad' || requestedMode === 'clash-squad') {
      game.selectedMap = 'dockyard';
      game.multiplayer?.setPartyMode?.('strike-squad', 'dockyard');
    }
    this.eventsTab = 'draw';
    this.armoryTab = 'primary'; // 'primary' | 'secondary'

    this.el = h(`<div class="menu" id="menu">
      <div class="bgfx"></div>
      <div class="main" id="menuMain"></div>
    </div>`);
    document.body.appendChild(this.el);
    this.main = this.el.querySelector('#menuMain');

    this.el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      if (b.dataset.eventTab) {
        this.eventsTab = b.dataset.eventTab;
      }
      game.audio.init(); game.audio.resume();
      game.audio.ui('click');
      this.action(b.dataset.act);
    });

    this.el.addEventListener('pointerover', (e) => {
      const b = e.target.closest('.btn, .wbtn, .att, .armory-weapon-card, .ff-widget, .ff-nav-tab, .armory-back-btn, .ff-start-btn');
      if (b && b !== this._hovered) { this._hovered = b; game.audio.ui('hover'); }
    });

    this.clickToPlay = h('<div id="clicktoplay">CLICK TO PLAY</div>');
    document.body.appendChild(this.clickToPlay);
    this.page = 'login';
    this.renderPage();
    this._initializeAuth();
  }

  async _initializeAuth() {
    if (!firebaseConfigured) {
      this.authState = 'unauthenticated';
      this.renderPage();
      return;
    }
    this.authState = 'initializing';
    this.authMessage = 'CHECKING SAVED SESSION…';
    this.renderPage();
    try {
      const redirectRes = await prepareAuth();
      if (redirectRes?.user) {
        await this.handleAuthenticatedUser(redirectRes.user);
      }
      this._authUnsubscribe = watchAuth((user) => this.handleAuthenticatedUser(user));
    } catch (error) {
      console.warn('Auth initialization check handled:', error);
      this.authState = 'error';
      this.authMessage = firebaseCredentialError(error);
      this.renderPage();
    }
  }

  async handleAuthenticatedUser(user) {
    if (!user) {
      this._startCloudSocial(null);
      this.authUser = null;
      this.authToken = '';
      if (isNativeGameShell() && localStorage.getItem('atomicfrontline.guestMode') === 'true') {
        const savedName = localStorage.getItem('atomicfrontline.callsign') || 'GUEST_OPERATOR';
        this.activateGuest(savedName);
        return;
      }
      localStorage.removeItem('atomicfrontline.guestMode');
      if (!isNativeGameShell()) {
        window.location.replace(`/?auth=required&next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
        return;
      }
      this.operatorProfile = null;
      this.authState = 'unauthenticated';
      this.authMessage = '';
      this.game.multiplayer?.setIdentity('', null);
      this.game.lobby?.setOperatorName(this.game.multiplayer?.playerName || 'OPERATOR');
      this.page = 'login';
      this.renderPage();
      return;
    }

    localStorage.removeItem('atomicfrontline.guestMode');

    if (this.authUser?.uid === user.uid && this.authState === 'authenticated' && this.operatorProfile) {
      try {
        const token = await user.getIdToken();
        if (token !== this.authToken) {
          this.authToken = token;
          this.game.multiplayer?.setIdentity(token, this.operatorProfile, 'firebase');
        }
      } catch (e) {
        console.warn('Silent token refresh:', e);
      }
      return;
    }

    if (this._loadingUid === user.uid) return;
    this._loadingUid = user.uid;

    this.authUser = user;
    this.authState = 'loading-profile';
    this.authMessage = 'AUTHENTICATED // RESTORING OPERATOR PROFILE…';
    this.page = 'login';
    this.renderPage();

    try {
      this.authToken = await user.getIdToken().catch(() => '');
      let profile = await loadPlayerProfile(user.uid);
      if (!profile) {
        try {
          const cached = localStorage.getItem('atomicfrontline.profile.' + user.uid);
          if (cached) profile = JSON.parse(cached);
        } catch {}
      }

      if (!profile) {
        const rawName = user.displayName || user.email?.split('@')[0] || 'OPERATOR';
        const cleanName = rawName.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 16);
        const finalNickname = cleanName.length >= 3 ? cleanName : ('SOLDIER_' + user.uid.slice(0, 4).toUpperCase());

        profile = {
          uid: user.uid,
          id: user.uid,
          playerId: user.uid,
          nickname: finalNickname,
          name: user.displayName || finalNickname,
          email: user.email || '',
          photoURL: user.photoURL || '',
          avatar: 'recon',
          level: 1,
          experience: 0,
          totalMatches: 0,
          wins: 0,
          kills: 0,
          deaths: 0,
          createdAt: new Date().toISOString(),
          settings: { ...this.s },
        };

        createPlayerProfileSafe(user, profile).catch((e) => {
          console.warn('Background profile save skipped:', e?.message || e);
        });
      }

      try {
        localStorage.setItem('atomicfrontline.profile.' + user.uid, JSON.stringify(profile));
        localStorage.setItem('atomicfrontline.callsign', profile.nickname || profile.name);
      } catch {}

      await this._activateProfile(profile, user);
    } catch (error) {
      console.error('Critical profile activation fallback:', error);
      const fallbackName = (user.displayName || 'OPERATOR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) || 'OPERATOR';
      const fallbackProfile = {
        uid: user.uid,
        id: user.uid,
        playerId: user.uid,
        nickname: fallbackName,
        name: user.displayName || fallbackName,
        email: user.email || '',
        photoURL: user.photoURL || '',
        avatar: 'recon',
        level: 1,
        experience: 0,
        totalMatches: 0,
        wins: 0,
        kills: 0,
        deaths: 0,
        createdAt: new Date().toISOString(),
        settings: { ...this.s },
      };
      await this._activateProfile(fallbackProfile, user);
    } finally {
      this._loadingUid = null;
    }
  }

  activateGuest(callsign = null) {
    if (!isNativeGameShell()) {
      this.page = 'login';
      this.authMessage = 'AUTHENTICATION REQUIRED TO PLAY IN BROWSER.';
      this.renderPage();
      return;
    }
    const chosen = (callsign || localStorage.getItem('atomicfrontline.callsign') || 'GUEST_' + Math.floor(1000 + Math.random() * 9000)).trim().slice(0, 16);
    const guestUid = localStorage.getItem('atomicfrontline.guestUid') || ('guest_' + Math.random().toString(36).slice(2, 10));
    localStorage.setItem('atomicfrontline.guestUid', guestUid);
    localStorage.setItem('atomicfrontline.callsign', chosen);
    localStorage.setItem('atomicfrontline.guestMode', 'true');

    const guestProfile = {
      id: guestUid,
      playerId: guestUid,
      uid: guestUid,
      nickname: chosen,
      name: chosen,
      avatar: 'recon',
      email: '',
      picture: '',
      isGuest: true,
      level: 1,
      experience: Number(this.s.career.xp || 0),
      totalMatches: Number(this.s.career.matches || 0),
      wins: Number(this.s.career.wins || 0),
      kills: Number(this.s.career.kills || 0),
      deaths: Number(this.s.career.deaths || 0),
      settings: { ...this.s },
    };

    this.operatorProfile = guestProfile;
    this.progression.setAccount(guestUid);
    // One-time starter grant for a brand-new account. Re-collecting it on every login would make
    // the mission grind pointless (the same exploit as a floor on the token balance).
    this.progression.grantStarterTokens(200);
    this.authState = 'authenticated';
    this.authMessage = '';
    this.game.lobby?.setProfile(guestProfile);
    this.game.lobby?.setOutfit(this.progression.data.equippedOutfit);
    this.game.multiplayer?.setIdentity('guest-token', guestProfile, 'guest');
    if (this.pendingPrivateRoomCode) {
      const code = this.pendingPrivateRoomCode;
      this.pendingPrivateRoomCode = '';
      this.page = 'private-room';
      this.game.multiplayer?.joinPrivateRoom(code);
    } else {
      this.page = 'home';
    }
    this.renderPage();
    if (!this.paused) {
      this.game.lobby?.show(true);
    }
    this.game.audio?.ui?.('streak');
  }

  async _activateProfile(profile, user = this.authUser) {
    let cloudProfile = null;
    if (user?.uid) {
      try { cloudProfile = await FriendsService.ensureProfile({ displayName: user.displayName || profile?.nickname || profile?.name, avatar: profile?.avatar }); }
      catch (error) { console.warn('Social profile setup is unavailable until Firebase Functions are deployed:', error?.message || error); }
    }
    const rawNick = profile?.nickname || profile?.name || user?.displayName || 'OPERATOR';
    const nickname = String(rawNick).replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) || 'OPERATOR';
    const normalized = {
      ...profile,
      id: user?.uid || profile?.id || 'uid_' + Date.now(),
      playerId: cloudProfile?.playerId || profile?.playerId || user?.uid || 'uid_' + Date.now(),
      name: nickname,
      nickname: nickname,
      email: profile?.email || user?.email || '',
      picture: profile?.photoURL || user?.photoURL || '',
      isGuest: false,
    };
    this.authUser = user;
    if (user?.getIdToken) {
      this.authToken = await user.getIdToken().catch(() => '');
    }
    this.operatorProfile = normalized;
    this.pendingSquadCode = new URLSearchParams(location.search).get('squad')?.trim().toUpperCase() || '';
    this.progression.setAccount(normalized.id);
    if (cloudProfile) {
      // The cloud profile only ever holds the defaults written at profile creation: `ruby: 1000`,
      // `pity: 0`, and no `equippedOutfit` at all (firestore.rules forbids the client from writing
      // ruby/pity and no callable updates them). Copying those fields over the local state wiped
      // every Ruby the player had earned, reset the Lucky Meter and unequipped the outfit on every
      // sign-in. adoptCloudWallet() seeds a brand-new account once and then leaves the local wallet
      // alone.
      this.progression.adoptCloudWallet(cloudProfile);
      this.progression.data.ownedSkins = [...new Set([...this.progression.data.ownedSkins, ...(Array.isArray(cloudProfile.ownedSkins) ? cloudProfile.ownedSkins : [])])];
      this.progression.data.ownedOutfits = [...new Set([...this.progression.data.ownedOutfits, ...(Array.isArray(cloudProfile.ownedOutfits) ? cloudProfile.ownedOutfits : [])])];
      this.progression._save();
    }
    this.authState = 'authenticated';
    this.authMessage = '';
    if (profile.level) this.s.career.xp = Number(profile.experience || this.s.career.xp || 0);
    if (profile.totalMatches !== undefined) this.s.career.matches = Number(profile.totalMatches) || 0;
    if (profile.wins !== undefined) this.s.career.wins = Number(profile.wins) || 0;
    if (profile.kills !== undefined) this.s.career.kills = Number(profile.kills) || 0;
    if (profile.deaths !== undefined) this.s.career.deaths = Number(profile.deaths) || 0;
    if (profile.settings) {
      const stored = profile.settings;
      for (const [key, min, max] of [['quality', 0, 3], ['fxQuality', 0, 3], ['fxIntensity', 0, 1.5], ['volume', 0, 1], ['fov', 60, 120], ['viewmodelFov', 35, 80], ['sensitivity', 0.1, 5], ['adsSensMult', 0.1, 3], ['renderScale', 0.5, 1], ['sharpness', 0, 1], ['adaptiveLevel', 0, 4], ['botCount', 1, 12]]) {
        if (Number.isFinite(stored[key]) && stored[key] >= min && stored[key] <= max) this.s[key] = stored[key];
      }
      for (const key of ['invertY', 'fpsCounter', 'dynamicRes', 'holdCrouch', 'toggleAds', 'reduceMotion', 'botCountAuto', 'godMode', 'qualityAuto', 'upscalingAuto', 'adaptiveQuality', 'fxTracers', 'fxMuzzle', 'fxCasings', 'fxShake', 'fxTeamColors', 'fxNearMiss']) {
        if (typeof stored[key] === 'boolean') this.s[key] = stored[key];
      }
      if (['off', 'quality', 'balanced', 'performance', 'dynamic'].includes(stored.upscaling)) this.s.upscaling = stored.upscaling;
      if (['recruit', 'regular', 'hardened', 'veteran'].includes(stored.botDifficulty)) this.s.botDifficulty = stored.botDifficulty;
      if (/^#[0-9a-f]{6}$/i.test(stored.crosshairColor || '')) this.s.crosshairColor = stored.crosshairColor;
      if (stored.loadout && WEAPONS[stored.loadout.primary] && WEAPONS[stored.loadout.secondary]) this.s.loadout = { ...this.s.loadout, ...stored.loadout };
      this.game.audio?.setVolume(this.s.volume);
      this.game.applyLoadoutChange?.();
      saveSettings(this.s);
    }
    this.game.lobby?.setProfile(normalized);
    this.game.lobby?.setOutfit(this.progression.data.equippedOutfit);
    this.game.multiplayer?.setIdentity(this.authToken, normalized, 'firebase');
    this._startCloudSocial(user);
    if (user?.uid) {
      this.game.hudLayout?.attachCloud?.(HudLayoutService, user.uid);
      this.game.hudLayout?.loadCloud?.(user.uid).then((loaded) => {
        if (loaded) this.game.hudLayoutApplier?.apply(this.game.hudLayout.layout);
      });
      saveLoginTime(user.uid).catch((error) => console.warn('Could not update player login time:', error));
    }
    this.page = this.pendingPrivateRoomCode ? 'private-room' : this.pendingSquadCode ? 'social' : 'home';
    if (this.pendingPrivateRoomCode) {
      const code = this.pendingPrivateRoomCode;
      this.pendingPrivateRoomCode = '';
      this.game.multiplayer?.joinPrivateRoom(code);
    }
    this.renderPage();
    if (!this.paused) {
      this.game.lobby?.show(true);
    }
  }

  async _startCloudSocial(user) {
    this._socialUnsubscribe?.(); this._presenceUnsubscribe?.(); this._squadUnsubscribe?.();
    for (const stop of this._friendPresenceUnsubs.values()) stop(); this._friendPresenceUnsubs.clear(); this.presenceByUid = {};
    this._socialUnsubscribe = this._presenceUnsubscribe = this._squadUnsubscribe = null;
    if (!user?.uid) { this.cloudFriends = []; this.friendRequests = []; this.squadInvites = []; this.squadState = null; return; }
    try { const mine = await SquadService.mine(); if (mine.squadId) this._watchSquad(mine.squadId); }
    catch (error) { console.info('Squad restore unavailable:', error?.message || error); }
    try {
      this._socialUnsubscribe = await FriendsService.listen(
        (rows) => {
          this.cloudFriends = rows;
          const ids = new Set(rows.map((f) => f.uid));
          for (const [id, stop] of this._friendPresenceUnsubs) if (!ids.has(id)) { stop(); this._friendPresenceUnsubs.delete(id); delete this.presenceByUid[id]; }
          for (const f of rows) if (!this._friendPresenceUnsubs.has(f.uid)) {
            try { const stop = PresenceService.listenStatus(f.uid, (status) => { this.presenceByUid[f.uid] = status || { state: 'offline' }; if (this.page === 'social' || this.page === 'home') this.renderPage(); }, (e) => console.info('Friend presence unavailable:', e?.message || e)); this._friendPresenceUnsubs.set(f.uid, stop); }
            catch (e) { console.info('Friend presence setup:', e?.message || e); }
          }
          if (this.page === 'social' || this.page === 'home') this.renderPage();
        },
        (requests) => { this.friendRequests = requests; if (this.page === 'social') this.renderPage(); },
        (invites) => { this.squadInvites = invites; if (invites[0]) this._showSquadInvite(invites[0]); if (this.page === 'social') this.renderPage(); },
        (error) => console.info('Social listeners unavailable:', error?.message || error)
      );
    } catch (error) { console.info('Social listen init:', error?.message || error); }
  }

  _showSquadInvite(invite) {
    if (this._activeInviteId === invite.id) return;
    this._activeInviteId = invite.id;
    const accept = confirm(`Squad invite received from ${invite.fromName || 'OPERATOR'}. Join squad now?`);
    if (!accept) return;
    SquadService.respondInvite(invite.id, 'accept')
      .then(() => { this._watchSquad(invite.squadId); this.page = 'home'; this.renderPage(); })
      .catch((error) => { this.socialNotice = error.message || 'COULD NOT RESPOND TO INVITE'; });
  }

  _watchSquad(id) {
    this._squadUnsubscribe?.();
    this._squadUnsubscribe = SquadService.listenSquad(
      id,
      (squad) => {
        this.squadState = squad;
        this.game.lobby?.setSquadState?.(squad);
        if (squad?.maxSize) this.game.lobby?.setSquadSize?.(squad.maxSize);
        this.renderPage();
      },
      (error) => { this.socialNotice = error.message || 'SQUAD CONNECTION UNAVAILABLE'; }
    );
  }

  persistSettingsToCloud() {
    if (!this.authUser?.uid) return;
    clearTimeout(this._cloudSettingsTimer);
    this._cloudSettingsTimer = setTimeout(() => {
      this._cloudSettingsTimer = null;
      savePlayerSettings(this.authUser?.uid, this.s).catch((error) => console.warn('Could not save player settings:', error));
    }, 700);
  }

  open(paused = false, page = null) {
    this.paused = paused;
    // Opening the lobby (or any non-pause menu) must clear the game's pause flag. Abort / end-match
    // used to leave game.paused = true behind the lobby, so the next menu action ran on a paused sim.
    if (!paused) this.game.paused = false;
    this.page = page || (paused ? 'home' : (this.operatorProfile ? 'home' : 'login'));
    // A gameplay cursor must never remain active above a full-screen menu, where it can swallow normal UI input.
    this.game.input?.dismissCursor?.();
    this.game.input?.unlock?.();
    this.el.classList.add('on');
    this.el.classList.toggle('paused', paused);
    this.renderPage();
    this.el.classList.remove('enter'); void this.el.offsetWidth; this.el.classList.add('enter');
  }

  close() {
    this.activeDrawer = null;
    this.el.classList.remove('on');
    this._stopGunPreview();
    this.game.lobby?.show(false);
    if (this.game.level?.group) {
      this.game.level.group.visible = true;
    }
  }
  get isOpen() { return this.el.classList.contains('on'); }

  action(act) {
    const g = this.game;
    const matchActs = ['quickmatch', 'start', 'tdm', 'ffa', 'gungame', 'duel', 'multiplayer', 'mp-private', 'mp-random'];
    if (matchActs.includes(act) && !isNativeGameShell() && (!this.authUser || this.operatorProfile?.isGuest)) {
      this.page = 'login';
      this.authMessage = 'SIGN IN WITH GOOGLE TO START BROWSER GAMEPLAY.';
      this.renderPage();
      return;
    }
    if (act === 'quickmatch' || act === 'start') {
      const mode = isBattleRoyaleMap(g.selectedMap)
        ? `br-${g.lobby?.squadSize === 2 ? 'duo' : g.lobby?.squadSize === 4 ? 'squad' : 'solo'}`
        : g.selectedMap === 'dockyard' ? 'strike-squad' : 'tdm';
      this.close();
      g.startMatch(mode, g.selectedMap);
      if (!g.input.touchActive) g.input.lock();
    } else if (act === 'multiplayer') {
      this.close();
      g.multiplayer?.open('private');
    } else if (act === 'mp-private') {
      this.page = 'private-room';
      const pr = g.multiplayer?.ensurePrivateRoom?.(g.multiplayer?.selectedMode || 'br', g.selectedMap || 'ashfall')
        || g.multiplayer?.currentPrivateRoom;
      if (pr?.members?.length) {
        g.lobby?.setPartyMembers?.(pr.members.map((mem) => ({ ...mem, ready: true, level: mem.level || 50 })));
      }
      this.renderPage();
    } else if (act === 'mp-random') {
      this.close();
      g.multiplayer?.open('random');
    } else if (act === 'tdm' || act === 'ffa' || act === 'gungame' || act === 'duel') {
      this.close();
      g.startMatch(act, g.selectedMap);
      if (!g.input.touchActive) g.input.lock();
    } else if (act === 'resume') {
      this.close(); g.paused = false;
      if (!g.input.touchActive) g.input.lock();
    } else if (act === 'hud-editor') {
      g.input.dismissCursor();
      g.input.unlock();
      this.close();
      g.paused = true;
      this.game.hudEditor?.show();
    } else if (act === 'login') {
      this.page = 'login'; this.renderPage();
    } else if (act === 'events-draw' || act === 'lucky-royale') {
      this.page = 'events'; this.eventsTab = 'draw'; this.renderPage();
    } else if (act === 'leave') {
      // Leaving mid-insertion must end the insertion: otherwise the skydive state survives the
      // match boundary and hijacks the next match (see Game.startMatch).
      g.airdrop?.cancel?.();
      g.started = false; g.hud.show(false); g.match.state = 'idle';
      g.input?.unlock?.();
      g.multiplayer?.leaveMatchRoom?.();
      g.mapLoot?.reset?.();
      g.zoneCircle?.stop?.();
      g.vehicles?.hideAll?.();
      this.open(false, 'home');
    } else if (act === 'toggle-fullscreen') {
      window.atomicDesktop?.toggleFullscreen?.();
    } else if (act === 'quit-desktop') {
      window.atomicDesktop?.quitApp?.();
    } else if (act === 'gunsmith' && g.started) { return;
    } else if (['settings', 'controls', 'gunsmith', 'credits', 'home', 'social', 'events', 'pass', 'lucky-royale'].includes(act)) {
      if (act === 'lucky-royale') {
        this.page = 'events'; this.eventsTab = 'draw';
      } else {
        this.page = this.page === act && act !== 'home' ? 'home' : act;
      }
      this.renderPage();
    }
  }

  renderPage() {
    const m = this.main;
    const activeElId = document.activeElement?.id || '';
    const savedJoinVal = m?.querySelector('#prJoinInput')?.value ?? '';
    const savedChatVal = m?.querySelector('#prRoomChatInput')?.value ?? '';
    clearInterval(this._eventCountdownTimer);
    this._eventCountdownTimer = null;
    const isHomeLobby = (this.page === 'home' || this.page === 'private-room') && !this.paused;
    this.el.classList.toggle('is-home-lobby', isHomeLobby);
    this.el.classList.toggle('is-armory-screen', this.page === 'gunsmith');
    this.el.classList.toggle('is-auth-screen', this.page === 'login' || this.page === 'create-profile');

    // CRITICAL: Ensure 3D lobby depot scene is ONLY visible during the home lobby, hiding map props
    this.game.lobby?.show(isHomeLobby);
    if (isHomeLobby && this.authState === 'authenticated' && !this.game.multiplayer?.ws) {
      this.game.multiplayer?.ensureSocialConnection?.();
    }
    if (this.game.level?.group) {
      this.game.level.group.visible = !isHomeLobby;
    }
    if (isHomeLobby) this.game.enterLobbyView?.();

    if (this.page !== 'gunsmith') this._stopGunPreview();

    // Only the pause home page is the pause card. Settings/Controls must still render while the
    // simulation is paused; previously every action kept drawing pauseHtml(), so those buttons
    // appeared to do nothing.
    if (this.paused && this.page === 'home') {
      m.innerHTML = this.pauseHtml();
    } else {
      const pages = {
        home: this.homeHtml,
        'private-room': this.privateRoomHtml,
        gunsmith: this.gunsmithHtml,
        settings: this.settingsHtml,
        controls: this.controlsHtml,
        credits: this.creditsHtml,
        social: this.socialHtml,
        events: this.eventsHtml,
        pass: this.passHtml,
        login: this.loginHtml,
        'create-profile': this.createProfileHtml,
      };
      const fn = pages[this.page] || this.homeHtml;
      m.innerHTML = fn.call(this);
    }
    this.bindPage();
    if (this.page === 'private-room') {
      const joinEl = m.querySelector('#prJoinInput');
      const chatEl = m.querySelector('#prRoomChatInput');
      if (joinEl && savedJoinVal) joinEl.value = savedJoinVal;
      if (chatEl && savedChatVal) chatEl.value = savedChatVal;
      if (activeElId === 'prJoinInput' && joinEl) joinEl.focus();
      else if (activeElId === 'prRoomChatInput' && chatEl) chatEl.focus();
    }
    if (this.page === 'events' || this.page === 'pass') this._startEventCountdowns();
    if (this.page === 'events' && this.eventsFocus === 'draw') {
      this.eventsFocus = null;
      requestAnimationFrame(() => this.main.querySelector('#event-draw')?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    }
  }

  _startEventCountdowns() {
    const update = () => {
      const now = Date.now();
      this.main.querySelectorAll('[data-event-countdown]').forEach((node) => {
        const remaining = Math.max(0, Number(node.dataset.eventCountdown) - now);
        const days = Math.floor(remaining / 86400000);
        const hours = Math.floor((remaining % 86400000) / 3600000);
        const minutes = Math.floor((remaining % 3600000) / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        node.textContent = days ? `${days}D ${String(hours).padStart(2, '0')}H` : `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
      });
    };
    update();
    this._eventCountdownTimer = setInterval(update, 1000);
  }

  pauseHtml() {
    const mapName = LOBBY_CONFIG.maps.find((m) => m.id === this.game.selectedMap)?.name || 'WARZONE';
    return `<div class="pause-screen">
      <div class="pause-card">
        <div class="pause-header">
          <span class="pause-badge">TACTICAL SIMULATION</span>
          <h2>MISSION PAUSED</h2>
          <p>${esc(this.game.mode?.name || 'COMBAT OPERATION')} · ${esc(mapName)}</p>
        </div>
        <div class="pause-actions">
          <button type="button" class="pause-btn primary" data-act="resume">
            ${ICONS.play} <span>RESUME COMBAT</span>
          </button>
          <button type="button" class="pause-btn" data-act="settings">
            ${ICONS.settings} <span>SETTINGS</span>
          </button>
          <button type="button" class="pause-btn" data-act="controls">
            ${ICONS.crosshair} <span>CONTROLS & KEYS</span>
          </button>
          <button type="button" class="pause-btn" data-act="hud-editor">
            ${ICONS.layout || ICONS.crosshair} <span>CUSTOMIZE HUD</span>
          </button>
          <button type="button" class="pause-btn danger" data-act="leave">
            ${ICONS.close} <span>ABORT & RETURN TO LOBBY</span>
          </button>
          ${window.atomicDesktop?.isDesktop ? `<button type="button" class="pause-btn danger" data-act="quit-desktop">
            ${ICONS.close} <span>QUIT TO DESKTOP</span>
          </button>` : ''}
        </div>
      </div>
    </div>`;
  }

  loginHtml() {
    const avatars = AVATARS.map((a) => `<label class="avatar-opt"><input type="radio" name="avatar" value="${a.id}" ${this.selectedAvatar === a.id ? 'checked' : ''}><span>${a.symbol}</span><small>${a.name}</small></label>`).join('');
    const err = this.authMessage ? `<div class="auth-stage-message" data-auth-message role="status" aria-live="polite">${esc(this.authMessage)}</div>` : '';
    return `<section class="auth-stage" aria-label="Operator Authentication">
      <div class="auth-stage-brand">
        <div class="brand-insignia">AF</div>
        <div><strong>ATOMIC FRONTLINE</strong><small>TACTICAL COMBAT NETWORK</small></div>
      </div>
      <div class="auth-entry-card">
        <div class="auth-entry-heading"><span>OPERATOR LOGIN</span><i></i></div>
        <p>Sign in to sync your rank, weapon skins, and friend squad. Guest play is available immediately.</p>
        ${err}
        <div class="auth-providers">
          <button type="button" class="auth-btn google" data-provider="google">
            <svg class="ui-svg-icon" viewBox="0 0 24 24" fill="currentColor"><path d="M12.24 10.285V13.4h6.887C18.2 16.14 15.645 18 12.24 18c-3.315 0-6-2.685-6-6s2.685-6 6-6c1.47 0 2.805.525 3.84 1.385l2.385-2.385C16.995 3.55 14.775 2.8 12.24 2.8 7.17 2.8 3.04 6.93 3.04 12s4.13 9.2 9.2 9.2c5.3 0 8.81-3.725 8.81-8.97 0-.6-.055-1.18-.16-1.745H12.24z"/></svg>
            <span>CONTINUE WITH GOOGLE</span>
          </button>
          <button type="button" class="auth-btn facebook" data-provider="facebook">
            <svg class="ui-svg-icon" viewBox="0 0 24 24" fill="currentColor"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
            <span>CONTINUE WITH FACEBOOK</span>
          </button>
        </div>
        ${isNativeGameShell() ? `<div class="auth-divider"><span>OR DEPLOY AS GUEST</span></div>
        <div class="guest-entry-box">
          <input type="text" id="guestCallsignInput" class="guest-callsign-input" placeholder="ENTER YOUR CALLSIGN" maxlength="16" value="${esc(localStorage.getItem('atomicfrontline.callsign') || 'GUEST_OPERATOR')}">
          <button type="button" class="auth-btn guest" data-guest-login>
            ${ICONS.play} <span>DEPLOY AS GUEST</span>
          </button>
          ${window.atomicDesktop?.isDesktop ? `<button type="button" class="auth-btn" data-act="quit-desktop" style="margin-top:8px;opacity:.85">
            ${ICONS.close} <span>QUIT TO DESKTOP</span>
          </button>` : ''}
        </div>` : `<div class="auth-divider"><span>VERIFIED ACCOUNT REQUIRED FOR BROWSER PLAY</span></div>`}
      </div>
    </section>`;
  }

  createProfileHtml() {
    const avatars = AVATARS.map((a) => `<label class="avatar-opt"><input type="radio" name="avatar" value="${a.id}" ${this.selectedAvatar === a.id ? 'checked' : ''}><span>${a.symbol}</span><small>${a.name}</small></label>`).join('');
    const shortId = this.authUser?.uid ? ('AF-' + this.authUser.uid.slice(0, 8).toUpperCase()) : 'AF-NEW';
    return `<section class="auth-stage" aria-label="Create Operator Profile">
      <div class="create-profile-card">
        <div class="auth-entry-heading"><span>CREATE YOUR OPERATOR</span><i></i></div>
        <p>Choose a callsign and field insignia. Your player ID stays with this account.</p>
        <div class="profile-preview"><div class="preview-avatar" data-preview-avatar>${AVATARS.find((a) => a.id === this.selectedAvatar)?.symbol || '◈'}</div><div><small>PROFILE PREVIEW</small><strong data-preview-name>YOUR CALLSIGN</strong><span>${esc(shortId)}</span></div></div>
        <form data-player-form novalidate>
          <label class="nickname-label" for="playerNickname">PLAYER NICKNAME <small>3–16 CHARACTERS · LETTERS, NUMBERS, UNDERSCORE</small></label>
          <input id="playerNickname" name="nickname" class="player-nickname" required minlength="3" maxlength="16" pattern="[A-Za-z0-9_]{3,16}" autocomplete="nickname" placeholder="Choose your callsign">
          <div class="nickname-status" data-nick-status role="status">CHECKING NICKNAME AVAILABILITY HAPPENS AS YOU TYPE</div>
          <fieldset class="avatar-picker"><legend>CHOOSE YOUR INSIGNIA</legend><div>${avatars}</div></fieldset>
          <div class="auth-stage-message" data-auth-message role="status" aria-live="polite">${esc(this.authMessage)}</div>
          <button type="submit" class="create-profile-submit" data-create-profile>CONFIRM OPERATOR <span>›</span></button>
        </form>
      </div>
      <footer class="auth-stage-foot"><span>IDENTITY: ${esc(this.authUser?.email || 'VERIFIED ACCOUNT')}</span><button type="button" data-signout>CANCEL AND SIGN OUT</button></footer>
    </section>`;
  }

  onPartyUpdated(party) {
    this.currentParty = party;
    if (this.page === 'home') {
      this.renderPage();
    }
  }

  setPartyError(msg) {
    this.showRubyToast(0, `SQUAD: ${msg}`);
    if (this.page === 'home') {
      this.renderPage();
    }
  }

  onPartyKicked(msg) {
    this.showRubyToast(0, msg || 'Removed from squad.');
    if (this.page === 'home') {
      this.renderPage();
    }
  }

  onPrivateRoomUpdated(room) {
    this.createdRoomCode = room?.code || '';
    if (this.page === 'social' || this.page === 'home' || this.page === 'private-room') {
      this.renderPage();
    }
  }

  onFriendsUpdated() {
    if (this.page === 'social') {
      this.renderPage();
    }
  }

  onFriendSearchResult(res) {
    this._lastUidSearch = res;
    if (this.page === 'social') {
      this.renderPage();
    }
  }

  onPrivateChatUpdated() {
    for (const sel of ['#socialRoomChatLog', '#prRoomChatLog']) {
      const log = this.main?.querySelector(sel);
      if (log && this.game.multiplayer?.roomChat) {
        log.innerHTML = this.game.multiplayer.roomChat.map((c) => `<div><b style="color:#dcae4f;">${esc(c.from)}:</b> ${esc(c.text)}</div>`).join('');
        log.scrollTop = log.scrollHeight;
      }
    }
  }

  toast(text) {
    this.showRubyToast(0, text);
  }

  homeHtml() {
    const g = this.game;
    const curMap = g.selectedMap || 'ashfall';
    const friends = this.cloudFriends || [];
    const online = new Set(friends.filter((friend) => this.presenceByUid?.[friend.uid]?.state === 'online').map((friend) => friend.uid));
    const career = this.s.career;
    const playerName = g.lobby?.operatorName || 'GUEST OPERATOR';
    const playerAvatar = AVATARS.find((avatar) => avatar.id === this.operatorProfile?.avatar)?.symbol || 'AF';
    const lvlInfo = levelInfo(career.xp);
    const lvl = lvlInfo.lvl;
    const rubyAmount = formatCurrency(this.progression?.data?.ruby ?? 0);
    const goldAmount = formatCurrency(this.progression?.data?.gold ?? (career.score * 10 + 25000));

    // Multiplayer Party State
    const party = g.multiplayer?.currentParty || {
      id: 'SOLO',
      code: 'AF-7492',
      hostId: 'LOCAL_HOST',
      mode: curMap === 'dockyard' ? 'tdm' : 'br',
      mapKey: curMap,
      members: [{
        id: this.authUser?.uid || 'guest',
        name: this.operatorProfile?.name || playerName,
        level: lvl,
        ready: true,
        isHost: true,
        weapon: this.s.loadout?.primary || 'm4'
      }],
      maxSize: 4
    };

    const isHost = party.hostId === g.multiplayer?.id || party.hostId === 'LOCAL_HOST' || !g.multiplayer?.id;
    const myMember = (party.members || []).find((m) => m.id === g.multiplayer?.id || m.name?.toLowerCase() === playerName.toLowerCase());
    const isReady = myMember ? myMember.ready : true;
    const allReady = (party.members || []).every((m) => m.ready);
    const partyMembers = party.members || [];
    const partyCapacity = party.maxSize || 4;
    const squadCapacity = partyCapacity;
    const partyMode = party.mode || (curMap === 'dockyard' ? 'tdm' : 'br');

    // Equipped weapon details
    const equippedGunId = this.s.loadout?.primary || 'm4';
    const equippedGunDef = WEAPONS[equippedGunId] || { name: 'M4A1', cls: 'Assault Rifle' };
    const equippedGunName = equippedGunId === 'm4' ? 'M4A1' : equippedGunDef.name;
    const equippedGunCls = (equippedGunDef.cls || 'TACTICAL').toUpperCase();

    return `<section class="ff-lobby" aria-label="Atomic Frontline Battle Royale Lobby">
      <!-- TOP COMMAND BAR -->
      <header class="ff-topbar">
        <div class="ff-profile-card" data-act="social" role="button" tabindex="0" title="Operator Profile & Stats">
          <div class="ff-avatar-frame">
            <span class="ff-avatar-glyph">${playerAvatar}</span>
          </div>
          <div class="ff-profile-meta">
            <div class="ff-profile-topline">
              <strong class="ff-callsign">${esc(this.operatorProfile?.name || playerName)}</strong>
              <div class="ff-rank-emblem" title="Heroic Rank">${ICONS.rankWings}</div>
            </div>
            <div class="ff-profile-subline">
              <span class="ff-lvl-tag">LV.${lvl}</span>
              <span class="ff-uid-tag" title="Your Unique Player ID">UID ${esc(g.multiplayer?.playerUid || 'LOCAL')}</span>
              <div class="ff-lvl-bar-track"><i style="width: ${Math.round(lvlInfo.frac * 100)}%"></i></div>
            </div>
          </div>
        </div>

        <div class="ff-currencies">
          <div class="ff-curr-item ff-gold" title="Combat Gold">
            <span class="ff-curr-badge">AF</span>
            <strong class="ff-curr-num">${goldAmount}</strong>
          </div>
          <div class="ff-curr-item ff-diamond" data-act="lucky-royale" role="button" tabindex="0" title="Ruby Diamonds · Click for Lucky Royale">
            <span class="ff-curr-ico">${ICONS.diamond}</span>
            <strong class="ff-curr-num">${rubyAmount}</strong>
            <span class="ff-curr-add">${ICONS.plus}</span>
          </div>
        </div>

        <div class="ff-top-actions">
          <button type="button" class="ff-icon-btn" data-act="settings" title="Settings" aria-label="Settings">
            ${ICONS.settings}
          </button>
          <button type="button" class="ff-icon-btn" data-toggle-drawer="squad" title="Squad Party" aria-label="Squad">
            ${ICONS.friends}
            ${partyMembers.length > 0 ? `<span class="ff-badge-dot">${partyMembers.length}</span>` : ''}
          </button>
          <button type="button" class="ff-icon-btn" data-act="social" title="Notices & Mail" aria-label="Mail">
            ${ICONS.mail}
          </button>
          ${window.atomicDesktop?.isDesktop ? `<button type="button" class="ff-icon-btn" data-act="toggle-fullscreen" title="Toggle Fullscreen (F11 / Alt+Enter)" aria-label="Toggle Fullscreen">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
          </button>
          <button type="button" class="ff-icon-btn" data-act="quit-desktop" title="Quit to Desktop" aria-label="Quit to Desktop">
            ${ICONS.close}
          </button>` : ''}
        </div>
      </header>

      <!-- 3D CENTER VIEWPORT DRAG-TO-ROTATE TRIGGER -->
      <div class="ff-center-viewport" data-lobby-drag title="Click and drag to rotate character 360°">
        <div class="ff-viewport-hint">${ICONS.rotate} <span>DRAG TO ROTATE OPERATOR</span></div>
      </div>

      ${this._nightglassArrivalHtml()}

      <!-- LEFT NAVIGATION RAIL -->
      <nav class="ff-left-nav-stack" aria-label="Lobby Navigation">
        <button type="button" class="ff-nav-tile" data-act="gunsmith" title="Weapon Customization & Armory">
          <span class="ff-tile-ico">${ICONS.armory}</span>
          <span class="ff-tile-label">ARMORY</span>
        </button>
        <button type="button" class="ff-nav-tile" data-act="events" data-event-tab="missions" title="Event Missions">
          <span class="ff-tile-ico">${ICONS.trophy}</span>
          <span class="ff-tile-label">MISSIONS</span>
        </button>
        <button type="button" class="ff-nav-tile" data-act="events" data-event-tab="requisition" title="Active Operations & Events">
          <span class="ff-tile-ico">${ICONS.calendar}</span>
          <span class="ff-tile-label">EVENTS</span>
        </button>
        <button type="button" class="ff-nav-tile ff-nav-pass" data-act="pass" title="Elite Pass Season Track">
          <span class="ff-tile-ico">${ICONS.medal || ICONS.trophy}</span>
          <span class="ff-tile-label">ELITE PASS</span>
        </button>
        <button type="button" class="ff-nav-tile" data-act="social" title="UID Friends Search & Private Rooms">
          <span class="ff-tile-ico">${ICONS.friends}</span>
          <span class="ff-tile-label">FRIENDS · UID</span>
        </button>
      </nav>

      <!-- RIGHT SIDEBAR: SQUAD SLOTS (4 Slots) & EQUIPPED WEAPON CARD -->
      <aside class="ff-right-squad-panel" aria-label="Squad Slots and Loadout">
        <div class="ff-squad-header">
          <span>SQUAD</span>
        </div>
        <div class="ff-squad-slots-stack">
          ${Array.from({ length: partyCapacity }, (_, i) => {
            const member = partyMembers[i];
            if (member) {
              return `<div class="ff-squad-slot-card filled">
                <div class="ff-slot-avatar">${playerAvatar}</div>
                <div class="ff-slot-info">
                  <div class="ff-slot-name-row">
                    <strong class="ff-slot-name">${esc(member.name || 'OPERATOR')}</strong>
                    ${isHost && !member.isHost ? `<button type="button" class="ff-slot-kick-btn" data-party-kick="${member.id}" title="Kick Member">${ICONS.close}</button>` : ''}
                  </div>
                  <div class="ff-slot-badge-row">
                    <span class="ff-slot-lvl">LV.${member.level || 50}</span>
                    <span class="ff-slot-ready-chip ${member.ready ? 'ready' : ''}">${member.isHost ? '★ HOST' : (member.ready ? 'READY' : 'PREP')}</span>
                  </div>
                </div>
              </div>`;
            }
            return `<div class="ff-squad-slot-card empty" data-toggle-drawer="squad" role="button" tabindex="0" title="Click to Invite Squadmate">
              <span class="ff-slot-add-ico">${ICONS.plus}</span>
            </div>`;
          }).join('')}
        </div>

        <!-- Equipped Weapon Card -->
        <div class="ff-equipped-weapon-card" data-act="gunsmith" role="button" tabindex="0" title="Equipped Primary Weapon · Click for Armory">
          <div class="ff-weap-card-info">
            <strong class="ff-weap-card-name">${esc(equippedGunName)}</strong>
            <span class="ff-weap-card-tag">${esc(equippedGunCls)}</span>
          </div>
          <div class="ff-weap-card-preview">
            ${ICONS.weapon}
          </div>
        </div>
      </aside>

      <!-- BOTTOM ACTION DOCK -->
      <footer class="ff-bottom-action-dock">
        <div class="ff-dock-comms">
          <button type="button" class="ff-action-pill ${g.multiplayer?.mic ? 'active' : ''}" id="btnToggleLobbyMic" title="Toggle Voice Mic (WebRTC Comms)">
            <span>🎙️</span>
            <span>${g.multiplayer?.mic ? 'MIC ON' : 'VOICE MIC'}</span>
          </button>
          <button type="button" class="ff-action-pill" data-toggle-drawer="squad" title="Squad Code & Roster">
            <span>SQUAD</span>
            <small>${esc(g.multiplayer?.currentPrivateRoom?.code || party.code || '')}</small>
          </button>
        </div>

        <div class="ff-dock-right-action">
          <div class="ff-dock-mode-bar">
            <button type="button" class="ff-map-open-btn" data-toggle-modal="mode">${ICONS.map} <span>MAP: ${esc(curMap.toUpperCase())}</span></button>
            <div class="ff-dock-mode-pills">
              <button type="button" class="ff-dock-mode-pill ${(partyMode === 'br' || partyMode.startsWith('br-')) ? 'active' : ''}" data-party-mode="br">BATTLE ROYALE</button>
              <button type="button" class="ff-dock-mode-pill ${['tdm', 'strike', 'strike-squad'].includes(partyMode) ? 'active' : ''}" data-party-mode="strike-squad">CLASH SQUAD</button>
            </div>
          </div>

          <button type="button" class="ff-start-btn-radiant ${allReady ? 'ready' : ''}" data-party-start-btn>
            <strong class="ff-start-label">${isHost ? 'START' : (isReady ? 'READY' : 'NOT READY')}</strong>
          </button>

          <div class="ff-dock-mp-split" aria-label="Multiplayer Options">
            <button type="button" class="ff-mp-split-btn" data-act="mp-private" title="Part 1: Pre-generated Room Code + Room Chat">
              <span>PRIVATE ROOM</span>
            </button>
            <button type="button" class="ff-mp-split-btn" data-act="mp-random" title="Part 2: Connect Randomly With Online Players">
              <span>RANDOM MATCH</span>
            </button>
          </div>
        </div>
      </footer>

      <!-- SIDE DRAWER: SQUAD MULTIPLAYER PARTY -->
      <div class="ff-drawer-backdrop ${this.activeDrawer === 'squad' ? 'open' : ''}" data-close-drawer></div>
      <aside class="ff-drawer ${this.activeDrawer === 'squad' ? 'open' : ''}" id="drawerSquad">
        <div class="ff-drawer-header">
          <h3>${ICONS.friends} MULTIPLAYER SQUAD</h3>
          <button type="button" class="ff-drawer-close" data-close-drawer>${ICONS.close}</button>
        </div>
        <div class="ff-drawer-body">
          <!-- INVITATION CODE CARD -->
          <div class="ff-party-code-card">
            <span class="ff-party-code-title">SQUAD INVITATION CODE</span>
            <div class="ff-party-code-display">${esc(party.code || 'AF-7492')}</div>
            <button type="button" class="ff-party-copy-btn" id="btnCopyPartyCode">
              ${ICONS.invite} <span>COPY CODE TO SHARE</span>
            </button>
          </div>

          <!-- JOIN VIA CODE -->
          <div class="ff-party-join-card">
            <label for="inputPartyCode">JOIN SQUAD BY CODE</label>
            <div class="ff-party-join-row">
              <input type="text" id="inputPartyCode" placeholder="ENTER CODE (e.g. AF-7492)" maxlength="12" autocomplete="off" spellcheck="false">
              <button type="button" id="btnJoinPartyCode" class="ff-party-join-btn">JOIN</button>
            </div>
          </div>

          <!-- ROSTER STATUS -->
          <div class="ff-party-roster-section">
            <div class="ff-party-roster-head">
              <span>SQUAD OPERATORS</span>
              <small>${partyMembers.length}/${partyCapacity} CONNECTED</small>
            </div>
            <div class="ff-party-roster-list">
              ${partyMembers.map((member, index) => {
                return `<div class="ff-party-member-row ${member.ready ? 'ready' : ''}">
                  <span class="ff-member-num">0${index + 1}</span>
                  <div class="ff-member-info">
                    <strong>${esc(member.name || 'OPERATOR')}</strong>
                    <small>LV.${member.level || 50} · ${member.isHost ? '★ SQUAD LEADER' : (member.ready ? 'READY FOR COMBAT' : 'PREPARING LOADOUT')}</small>
                  </div>
                  <div class="ff-member-actions">
                    ${isHost && !member.isHost ? `<button type="button" class="ff-kick-chip" data-party-kick="${member.id}" title="Kick from Squad">${ICONS.close}</button>` : ''}
                    <span class="ff-ready-pill ${member.ready ? 'ready' : ''}">${member.isHost ? 'HOST' : (member.ready ? 'READY' : 'PREP')}</span>
                  </div>
                </div>`;
              }).join('')}
            </div>
          </div>

          <!-- ONLINE FRIENDS LIST -->
          <div class="ff-party-friends-section">
            <div class="ff-party-friends-head">
              <span>ONLINE FRIENDS</span>
              <small>${online.size} ONLINE</small>
            </div>
            <div class="ff-party-friends-list">
              ${friends.length ? friends.map((friend) => {
                const isOnline = online.has(friend.uid);
                return `<div class="ff-party-friend-row">
                  <div class="ff-friend-info">
                    <strong>${esc(friend.displayName || 'OPERATOR')}</strong>
                    <small class="${isOnline ? 'online' : 'offline'}">${isOnline ? '● ONLINE' : '○ OFFLINE'}</small>
                  </div>
                  <button type="button" class="ff-invite-friend-btn" data-invite-friend="${esc(friend.displayName || friend.uid)}">INVITE</button>
                </div>`;
              }).join('') : '<p class="ff-empty-notes">No friends in list yet. Share your Squad Code above to play together!</p>'}
            </div>
          </div>

          <!-- FOOTER ACTIONS -->
          <div class="ff-drawer-foot">
            ${!isHost ? `<button type="button" class="ff-drawer-btn" id="btnTogglePartyReady">${isReady ? 'CANCEL READY' : 'SET READY'}</button>` : ''}
            <button type="button" class="ff-drawer-btn danger" id="btnLeaveParty">LEAVE SQUAD</button>
          </div>
        </div>
      </aside>

      <!-- SIDE DRAWER: FRIENDS LIST -->
      <div class="ff-drawer-backdrop ${this.activeDrawer === 'friends' ? 'open' : ''}" data-close-drawer></div>
      <aside class="ff-drawer ${this.activeDrawer === 'friends' ? 'open' : ''}" id="drawerFriends">
        <div class="ff-drawer-header">
          <h3>${ICONS.friends} SQUAD FRIENDS</h3>
          <button type="button" class="ff-drawer-close" data-close-drawer>${ICONS.close}</button>
        </div>
        <div class="ff-drawer-body">
          <div class="ff-drawer-online-bar">
            <span>ONLINE OPERATORS: <b>${online.size}</b></span>
            <button type="button" class="ff-mini-add-btn" data-act="social">MANAGE</button>
          </div>
          <div class="ff-friends-scroll">
            ${friends.length ? friends.map((friend) => {
              const isOnline = online.has(friend.uid);
              return `<div class="ff-friend-entry">
                <span class="ff-friend-dot ${isOnline ? 'online' : ''}"></span>
                <div class="ff-friend-meta">
                  <strong>${esc(friend.displayName || 'OPERATOR')}</strong>
                  <small>${isOnline ? 'ONLINE · READY' : 'OFFLINE'}</small>
                </div>
                ${isOnline ? `<button type="button" class="ff-friend-invite-btn" data-cloud-invite="${esc(friend.uid)}">INVITE</button>` : ''}
              </div>`;
            }).join('') : '<p class="ff-empty-hint">No friends added yet. Open social menu to search players.</p>'}
          </div>
        </div>
      </aside>

      <!-- MODAL: MODE & MAP SELECTOR -->
      <div class="ff-modal-backdrop ${this.activeDrawer === 'mode' ? 'open' : ''}" data-close-modal>
        <div class="ff-mode-modal" onclick="event.stopPropagation()">
          <div class="ff-modal-header">
            <h3>SELECT GAME MODE</h3>
            <button type="button" class="ff-modal-close" data-close-modal>${ICONS.close}</button>
          </div>
          <div class="ff-modal-grid">
            <!-- Mode 1: Battle Royale -->
            <div class="ff-mode-card ${isBattleRoyaleMap(curMap) ? 'active' : ''}" data-pick-mode="br" role="button" tabindex="0" aria-label="Select Battle Royale">
              <div class="ff-mode-card-header">
                <strong>BATTLE ROYALE</strong>
                <span class="ff-chip">PARACHUTE DROP</span>
              </div>
              <p>Deploy from the transport carrier, parachute into combat, scavenge tactical loot, and survive the collapsing zone.</p>
              <div class="ff-mode-size-pills">
                <button type="button" class="ff-size-pill ${squadCapacity === 1 ? 'sel' : ''}" data-set-capacity="1">SOLO (1)</button>
                <button type="button" class="ff-size-pill ${squadCapacity === 2 ? 'sel' : ''}" data-set-capacity="2">DUO (2)</button>
                <button type="button" class="ff-size-pill ${squadCapacity === 4 ? 'sel' : ''}" data-set-capacity="4">SQUAD (4)</button>
              </div>
              <div class="ff-map-pick-row">
                <button type="button" class="ff-map-select-btn ${curMap === 'ashfall' ? 'active' : ''}" data-choose-map="ashfall">
                  <span>ASHFALL ISLAND</span>
                  <small>2.4 KM OPEN WORLD · 14 BIOMES</small>
                </button>
                <button type="button" class="ff-map-select-btn ${curMap === 'airdrop' ? 'active' : ''}" data-choose-map="airdrop">
                  <span>AIRDROP WARZONE</span>
                  <small>720M WARZONE · 12 SECTORS</small>
                </button>
              </div>
            </div>

            <!-- Mode 2: Strike Squad -->
            <div class="ff-mode-card ${curMap === 'dockyard' ? 'active' : ''}" data-pick-mode="strike" role="button" tabindex="0" aria-label="Select Strike Squad">
              <div class="ff-mode-card-header">
                <strong>STRIKE SQUAD</strong>
                <span class="ff-chip">4 VS 4 ROUND COMBAT</span>
              </div>
              <p>Fast-paced 4v4 tactical elimination with buy phases, combat economy, and objective rounds in Dockyard Harbor.</p>
              <div class="ff-map-pick-row">
                <button type="button" class="ff-map-select-btn ${curMap === 'dockyard' ? 'active' : ''}" data-choose-map="dockyard">
                  <span>DOCKYARD HARBOR</span>
                  <small>CONTAINER TERMINAL (TDM)</small>
                </button>
              </div>
            </div>
          </div>
          <div class="ff-modal-foot">
            <button type="button" class="ff-private-match-btn" data-act="social">PRIVATE MATCH (CUSTOM ROOM)</button>
          </div>
        </div>
      </div>
    </section>`;
  }

  privateRoomHtml() {
    const g = this.game;
    const mp = g.multiplayer;
    const pr = mp?.currentPrivateRoom || {
      code: this.createdRoomCode || '------',
      hostId: mp?.id || 'LOCAL',
      mode: mp?.selectedMode || 'br',
      mapKey: g.selectedMap || 'ashfall',
      members: [{ id: mp?.id || 'LOCAL', name: this.operatorProfile?.name || g.lobby?.operatorName || 'OPERATOR', isHost: true }],
      maxPlayers: 16,
    };
    const members = pr.members || [];
    const isHost = !pr.hostId || pr.hostId === mp?.id || pr.hostId === 'LOCAL';
    const curMode = mp?.selectedMode || pr.mode || 'br';
    const playerAvatar = AVATARS.find((avatar) => avatar.id === this.operatorProfile?.avatar)?.symbol || 'AF';
    const chatHtml = (mp?.roomChat || []).map((c) => `<div><b style="color:#dcae4f;">${esc(c.from)}:</b> ${esc(c.text)}</div>`).join('');

    return `<section class="ff-lobby ff-private-room-view" aria-label="Private Room Waiting Lobby">
      <header class="ff-topbar">
        <div class="ff-profile-card" data-act="social" role="button" tabindex="0">
          <div class="ff-avatar-frame"><span class="ff-avatar-glyph">${playerAvatar}</span></div>
          <div class="ff-profile-meta">
            <div class="ff-profile-topline"><strong class="ff-callsign">${esc(this.operatorProfile?.name || g.lobby?.operatorName || 'OPERATOR')}</strong></div>
            <div class="ff-profile-subline"><span class="ff-uid-tag">UID ${esc(mp?.playerUid || 'LOCAL')}</span></div>
          </div>
        </div>
        <div class="ff-pr-header-pill">
          <b>PRIVATE ROOM</b>
          <span>${members.length} / ${pr.maxPlayers || 16} IN ROOM · ${members.length > 1 ? 'READY TO LAUNCH' : 'WAITING FOR BUDDIES TO JOIN'}</span>
        </div>
        <div class="ff-top-actions">
          <button type="button" class="ff-action-pill" data-act="home"><span>← LOBBY</span></button>
        </div>
      </header>

      <div class="ff-center-viewport" data-lobby-drag title="Drag to rotate your 3D operator waiting in room">
        <div class="ff-viewport-hint">${ICONS.rotate} <span>WAITING IN ROOM · ${members.length} OPERATOR${members.length === 1 ? '' : 'S'}</span></div>
      </div>

      <aside class="ff-pr-left-card" aria-label="Private Room Code and Chat">
        <div class="ff-pr-code-block">
          <small>ROOM CODE (ONLY NUMBERS · SHARE TO JOIN)</small>
          <strong data-pr-code>${esc(pr.code || '------')}</strong>
          <div class="ff-pr-share-row">
            <button type="button" id="btnPrCopyCode">COPY CODE</button>
            <button type="button" id="btnPrCopyLink">COPY INVITE LINK</button>
          </div>
        </div>

        <div class="ff-pr-join-row">
          <input id="prJoinInput" maxlength="12" placeholder="Paste buddy's 6-digit code…" autocomplete="off">
          <button type="button" id="btnPrJoin">JOIN</button>
        </div>

        <div class="ff-pr-modes">
          <button type="button" class="ff-dock-mode-pill ${curMode === 'br' || curMode.startsWith('br-') ? 'active' : ''}" data-pr-mode="br" ${!isHost ? 'disabled' : ''}>BATTLE ROYALE</button>
          <button type="button" class="ff-dock-mode-pill ${['strike-squad', 'strike'].includes(curMode) ? 'active' : ''}" data-pr-mode="strike-squad" ${!isHost ? 'disabled' : ''}>CLASH SQUAD</button>
          <button type="button" class="ff-dock-mode-pill ${curMode === 'tdm' ? 'active' : ''}" data-pr-mode="tdm" ${!isHost ? 'disabled' : ''}>TDM</button>
          <button type="button" class="ff-dock-mode-pill ${curMode === 'duel' ? 'active' : ''}" data-pr-mode="duel" ${!isHost ? 'disabled' : ''}>1v1</button>
        </div>

        <div class="ff-pr-chat">
          <small>ROOM CHAT</small>
          <div id="prRoomChatLog">${chatHtml || '<span class="ff-pr-chat-empty">Room live — send a message or share your code above!</span>'}</div>
          <div class="ff-pr-join-row">
            <input id="prRoomChatInput" maxlength="200" placeholder="Chat with room buddies…">
            <button type="button" id="btnPrRoomChatSend">SEND</button>
          </div>
        </div>
      </aside>

      <aside class="ff-right-squad-panel" aria-label="Room Operators">
        <div class="ff-squad-header"><span>ROOM OPERATORS (${members.length})</span></div>
        <div class="ff-squad-slots-stack">
          ${Array.from({ length: Math.max(4, members.length) }, (_, i) => {
            const mem = members[i];
            if (mem) {
              return `<div class="ff-squad-slot-card filled">
                <div class="ff-slot-avatar">${playerAvatar}</div>
                <div class="ff-slot-info">
                  <div class="ff-slot-name-row"><strong class="ff-slot-name">${esc(mem.name || 'OPERATOR')}</strong></div>
                  <div class="ff-slot-badge-row"><span class="ff-slot-ready-chip ready">${mem.isHost ? '★ HOST' : 'JOINED'}</span></div>
                </div>
              </div>`;
            }
            return `<div class="ff-squad-slot-card empty" id="btnPrCopySlot_${i}" title="Copy Invite Link to Share">
              <span class="ff-slot-add-ico">${ICONS.plus}</span>
            </div>`;
          }).join('')}
        </div>
      </aside>

      <footer class="ff-bottom-action-dock">
        <div class="ff-dock-comms">
          <button type="button" class="ff-action-pill ${mp?.mic ? 'active' : ''}" id="btnToggleLobbyMic">
            <span>🎙️</span><span>${mp?.mic ? 'MIC ON' : 'VOICE MIC'}</span>
          </button>
          <button type="button" class="ff-action-pill" id="btnPrCreateFresh"><span>+ NEW CODE</span></button>
        </div>
        <div class="ff-dock-right-action">
          <button type="button" class="ff-start-btn-radiant ${isHost ? 'ready' : ''}" id="btnPrStartMatch" ${!isHost ? 'disabled' : ''}>
            <strong class="ff-start-label">${isHost ? `START MATCH (${members.length})` : 'WAITING FOR HOST'}</strong>
          </button>
        </div>
      </footer>
    </section>`;
  }

  _nightglassArrivalHtml() {
    let shouldShow = false;
    try {
      shouldShow = !sessionStorage.getItem('af.nightglass.arrival.seen');
      if (shouldShow) sessionStorage.setItem('af.nightglass.arrival.seen', '1');
    } catch { shouldShow = false; }
    if (!shouldShow) return '';
    return `<aside class="nightglass-arrival" role="status" aria-label="New Operation Nightglass event">
      <div class="arrival-mark">${ICONS.gift}</div>
      <div class="arrival-copy"><small>NEW FIELD EVENT · LIMITED REQUISITION</small><strong>OPERATION NIGHTGLASS</strong><span>Ironveil KR-47 · Nightglass Recon kit · daily free draw</span></div>
      <button type="button" class="arrival-open" data-act="lucky-royale">LUCKY ROYALE</button>
      <button type="button" class="arrival-dismiss" data-dismiss-nightglass aria-label="Dismiss event banner">${ICONS.close}</button>
    </aside>`;
  }

  gunsmithHtml() {
    const lo = this.s.loadout;
    const cur = this.gsWeapon || lo.primary;
    this.gsWeapon = cur;
    const def = WEAPONS[cur];
    const att = { ...(def.defaults || {}), ...(lo.attachments[cur] || {}) };
    const slotName = this.armoryTab;
    const listIds = slotName === 'primary' ? PRIMARY_LIST : SECONDARY_LIST;

    const listHtml = listIds.map((id) => {
      const w = WEAPONS[id];
      const eq = (slotName === 'primary' ? lo.primary : lo.secondary) === id;
      const isSel = id === cur;
      return `<div class="armory-weapon-card ${isSel ? 'sel' : ''}" data-gs-weapon="${id}" data-gs-slot="${slotName}">
        <div class="armory-weapon-meta">
          <strong>${esc(w.name)}</strong>
          <small>${esc(w.cls).toUpperCase()}</small>
        </div>
        ${eq ? '<span class="armory-eq-tag">EQUIPPED</span>' : ''}
      </div>`;
    }).join('');

    const slotsHtml = SLOTS.map((slot) => {
      const opts = def.attachments.filter((a) => ATTACHMENTS[a].slot === slot);
      if (!opts.length) return '';
      return `<div class="armory-slot-row">
        <span class="armory-slot-label">${slot}</span>
        <div class="armory-slot-options">
          <button type="button" class="armory-att-btn ${!att[slot] ? 'sel' : ''}" data-gs-att="${slot}" data-gs-val="">NONE</button>
          ${opts.map((a) => `<button type="button" class="armory-att-btn ${att[slot] === a ? 'sel' : ''}" data-gs-att="${slot}" data-gs-val="${a}">${esc(ATTACHMENTS[a].name)}</button>`).join('')}
        </div>
      </div>`;
    }).join('');

    const base = computeStats(cur, {});
    const st = computeStats(cur, att);
    const bar = (label, v, b, max, invert = false, fmt = (x) => x) => {
      const pct = Math.min(100, (v / max) * 100), bp = Math.min(100, (b / max) * 100);
      const better = invert ? v < b : v > b;
      const deltaClass = Math.abs(v - b) < 1e-6 ? '' : better ? 'up' : 'down';
      return `<div class="armory-stat-row">
        <span class="armory-stat-label">${label}</span>
        <div class="armory-stat-bar-track">
          <div class="armory-stat-bar-fill" style="width: ${Math.min(pct, bp)}%"></div>
          ${deltaClass ? `<div class="armory-stat-bar-delta ${deltaClass}" style="left: ${Math.min(pct, bp)}%; width: ${Math.abs(pct - bp)}%"></div>` : ''}
        </div>
        <span class="armory-stat-val ${deltaClass}">${fmt(v)}</span>
      </div>`;
    };

    const ttk = Math.ceil(100 / st.damage[0]) - 1;
    const isEquipped = (slotName === 'primary' ? lo.primary : lo.secondary) === cur;

    return `<section class="armory-screen" aria-label="Weapon Armory">
      <!-- HEADER -->
      <header class="armory-header">
        <button type="button" class="armory-back-btn" data-act="home">
          ${ICONS.back}
          <span>LOBBY</span>
        </button>
        <div class="armory-title">
          ARMORY & LOADOUT <small>// FIELD GUNSMITH</small>
        </div>
        <span class="armory-eq-tag">LOADOUT: ${esc(WEAPONS[lo.primary]?.name)} / ${esc(WEAPONS[lo.secondary]?.name)}</span>
      </header>

      <!-- 3-COLUMN BODY -->
      <div class="armory-body">
        <!-- COLUMN 1: WEAPON CATALOG -->
        <div class="armory-catalog">
          <div class="armory-cat-tabs">
            <button type="button" class="armory-cat-tab ${slotName === 'primary' ? 'active' : ''}" data-armory-tab="primary">PRIMARY</button>
            <button type="button" class="armory-cat-tab ${slotName === 'secondary' ? 'active' : ''}" data-armory-tab="secondary">SECONDARY</button>
          </div>
          <div class="armory-weapons-list">
            ${listHtml}
          </div>
          <button type="button" class="armory-equip-btn" data-armory-equip="${cur}" ${isEquipped ? 'disabled' : ''}>
            ${isEquipped ? 'EQUIPPED IN LOADOUT' : `EQUIP AS ${slotName.toUpperCase()}`}
          </button>
        </div>

        <!-- COLUMN 2: 3D PREVIEW & ATTACHMENT SLOTS -->
        <div class="armory-stage">
          <div class="armory-canvas-frame">
            <canvas data-gun-preview></canvas>
            <div class="armory-canvas-overlay">
              <h2>${esc(def.name)}</h2>
              <span>${esc(def.cls).toUpperCase()}</span>
            </div>
            <div class="armory-drag-tip">${ICONS.rotate} DRAG TO ROTATE 360°</div>
          </div>
          <div class="armory-slots-panel">
            ${slotsHtml}
          </div>
        </div>

        <!-- COLUMN 3: PERFORMANCE TELEMETRY -->
        <div class="armory-telemetry">
          <div class="armory-telemetry-head">PERFORMANCE TELEMETRY</div>
          <div class="armory-stats-scroll">
            ${bar('Damage', st.damage[0], base.damage[0], 130)}
            ${bar('Range', st.range[1], base.range[1], 160, false, (x) => Math.round(x) + 'm')}
            ${bar('Fire rate', st.rpm, base.rpm, 1100, false, (x) => x + ' rpm')}
            ${bar('ADS time', st.ads, base.ads, 0.6, true, (x) => Math.round(x * 1000) + 'ms')}
            ${bar('Recoil control', 2 - st.vRecoilMul, 2 - base.vRecoilMul, 1.4, false, (x) => Math.round(x * 100) + '%')}
            ${bar('Mobility', st.mobility, base.mobility, 1.1, false, (x) => Math.round(x * 100) + '%')}
            ${bar('Magazine', st.mag, base.mag, 100)}
            ${bar('Tac reload', st.tacReload || st.shellReload, base.tacReload || base.shellReload, 6, true, (x) => x.toFixed(2) + 's')}
            ${bar('Hip spread', st.hipSpread, base.hipSpread, 7, true, (x) => x.toFixed(1) + '°')}
          </div>
          <div class="armory-ttk-cards">
            <div class="armory-ttk-card">
              <span>SHOTS TO KILL</span>
              <strong>${ttk + 1} HITS</strong>
            </div>
            <div class="armory-ttk-card">
              <span>TIME TO KILL (TTK)</span>
              <strong>${Math.round((ttk * 60000) / st.rpm)} MS</strong>
            </div>
          </div>
        </div>
      </div>
    </section>`;
  }

  socialHtml() {
    const lb = this.game.lobby;
    const opName = lb?.operatorName || 'OPERATOR';
    const friends = this.cloudFriends;
    const insignia = AVATARS.find((avatar) => avatar.id === this.operatorProfile?.avatar)?.symbol || '◈';
    return `<div class="screen-subpage">
      <div class="screen-back-bar">
        <button type="button" class="armory-back-btn" data-act="home">${ICONS.back} <span>LOBBY</span></button>
        <h2>OPERATOR NETWORK & SOCIAL</h2>
      </div>
      <div class="card op-profile-card">
        <h3>OPERATOR PROFILE &amp; UNIQUE ID (UID)</h3>
        ${!this.operatorProfile?.isGuest && this.operatorProfile?.name ? `<div class="operator-account"><span class="profile-insignia" aria-label="${esc(this.operatorProfile.avatar || 'operator')} insignia">${insignia}</span><div><b>${esc(this.operatorProfile.name)}</b><small>UID: <strong data-own-uid>${esc(this.game.multiplayer?.playerUid || this.operatorProfile.playerId || this.operatorProfile.id)}</strong> <button type="button" id="btnCopyOwnUid">COPY UID</button></small><small>${esc(this.operatorProfile.email || 'FIREBASE ACCOUNT')}</small></div><button type="button" class="btn-login-save" data-signout>SIGN OUT</button></div>` : `<div class="auth-copy">Active Operator: <b>${esc(this.operatorProfile?.name || opName)}</b> · Your UID: <strong data-own-uid style="color:#dcae4f;">${esc(this.game.multiplayer?.playerUid || 'UID-LOCAL')}</strong> <button type="button" id="btnCopyOwnUid" class="btn-login-save" style="padding:3px 8px;font-size:11px;">COPY UID</button></div><button type="button" class="btn-login-save" data-act="login">LINK GOOGLE ACCOUNT</button>`}
        <div class="op-stats-summary">
          <span>STATUS: <b>${!this.operatorProfile?.isGuest && this.operatorProfile?.name ? 'GOOGLE VERIFIED' : 'ONLINE READY (GUEST)'}</b></span>
          <span>DIVISION: <b>SPECOPS RECON</b></span>
          <span>VOICE MIC: <b>${this.game.multiplayer?.mic ? 'ACTIVE' : 'OFF (PRESS M IN MATCH)'}</b></span>
        </div>
      </div>

      <div class="card friends-list-card">
        <div class="friends-head">
          <h3>FIND REAL FRIEND BY UID</h3>
          <small>${(this.game.multiplayer?.onlineUsers?.length || 0)} OTHER ONLINE NOW</small>
        </div>
        <div class="search-player-bar" style="margin-bottom:10px;">
          <input id="uidSearchInput" value="${esc(this._lastUidSearch?.query || '')}" placeholder="Enter friend's exact UID or Callsign (e.g. UID-48291035)" autocomplete="off">
          <button type="button" id="btnSearchUid">SEARCH UID</button>
        </div>
        ${(() => {
          const sr = this._lastUidSearch;
          if (!sr) return '';
          if (!sr.results?.length) {
            return `<div id="uidSearchResult" class="empty-state-notice" style="padding:12px;border:1px solid rgba(248,113,113,.35);color:#fca5a5;"><strong>NOT AVAILABLE</strong><p>${esc(sr.message || `No real operator found matching "${sr.query}".`)}</p></div>`;
          }
          return `<div id="uidSearchResult" class="friends-grid">${sr.results.map((u) => `
            <div class="friend-row">
              <div class="friend-info">
                <span class="friend-name"><b>${esc(u.name)}</b> <small>${esc(u.uid)}</small></span>
                <span class="friend-status">${esc(u.statusLabel)}</span>
              </div>
              <div class="friend-actions">
                ${u.isOnline ? `<button type="button" class="btn-fr-invite" data-send-friend-req="${esc(u.uid)}">ADD FRIEND</button>` : `<small>OFFLINE</small>`}
              </div>
            </div>
          `).join('')}</div>`;
        })()}
        ${(() => {
          const reqs = this.game.multiplayer?.incomingFriendRequests || [];
          if (!reqs.length) return '';
          return `<div style="margin:10px 0;"><h4 style="margin:0 0 6px;color:#dcae4f;">INCOMING FRIEND REQUESTS</h4>${reqs.map((r) => `
            <div class="friend-row">
              <span><b>${esc(r.name)}</b> <small>${esc(r.uid)}</small></span>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn-fr-invite" data-accept-friend="${esc(r.uid)}">ACCEPT</button>
                <button type="button" data-decline-friend="${esc(r.uid)}">DECLINE</button>
              </div>
            </div>
          `).join('')}</div>`;
        })()}
        <div class="friends-head" style="margin-top:10px;">
          <h3>REAL FRIENDS LIST</h3>
          <small>${(this.game.multiplayer?.realFriends?.length || 0) + friends.length} SAVED FRIENDS</small>
        </div>
        <div class="friends-grid">
          ${(() => {
            const realList = this.game.multiplayer?.realFriends || [];
            const onlineUsers = this.game.multiplayer?.onlineUsers || [];
            if (!realList.length && !friends.length) {
              return `<div class="empty-state-notice"><span class="empty-state-icon">${ICONS.friends}</span><strong>NO FRIENDS ADDED YET</strong><p>Search your friend's real UID above to check if they are online and add them.</p></div>`;
            }
            const realHtml = realList.map((rf) => {
              const live = onlineUsers.find((u) => u.uid?.toLowerCase() === rf.uid?.toLowerCase());
              const statusTxt = live?.room ? 'ONLINE · IN MATCH' : live ? 'ONLINE · IN LOBBY' : 'OFFLINE';
              return `<div class="friend-row">
                <div class="friend-info">
                  <span class="friend-name"><b>${esc(rf.name)}</b> <small>${esc(rf.uid)}</small></span>
                  <span class="friend-status">${statusTxt}</span>
                </div>
                <div class="friend-actions">
                  <button type="button" class="btn-fr-invite" data-invite-friend="${esc(rf.uid)}" ${!live ? 'disabled' : ''}>INVITE TO ROOM</button>
                </div>
              </div>`;
            }).join('');
            const cloudHtml = friends.map((f) => `
              <div class="friend-row">
                <div class="friend-info">
                  <span class="friend-name"><b>${esc(f.displayName || 'OPERATOR')}</b> <small>${esc(f.playerId || '')}</small></span>
                  <span class="friend-status">${this.presenceByUid?.[f.uid]?.state === 'online' ? 'ONLINE · READY TO PLAY' : 'OFFLINE'}</span>
                </div>
                <div class="friend-actions">
                  <button type="button" class="btn-fr-invite" data-cloud-invite="${esc(f.uid)}" ${this.presenceByUid?.[f.uid]?.state !== 'online' ? 'disabled' : ''}>INVITE TO SQUAD</button>
                </div>
              </div>
            `).join('');
            return realHtml + cloudHtml;
          })()}
        </div>
      </div>
      <div class="card friends-list-card"><h3>SQUAD CONTROL</h3>
        ${this.pendingSquadCode ? `<p>Squad link detected: ${esc(this.pendingSquadCode)}</p><button type="button" data-join-shared>JOIN LINKED SQUAD</button>` : ''}
        ${this.squadState ? `<p>MODE: ${esc(this.squadState.mode)} · MAP: ${esc(this.squadState.map)} · HOST: ${esc(this.squadState.hostUid === this.authUser?.uid ? 'YOU' : 'SQUAD LEADER')}</p>${this.squadState.hostUid === this.authUser?.uid ? `<div class="search-player-bar"><select id="squadMode"><option value="br-solo">Battle Royale · Solo</option><option value="br-duo">Battle Royale · Duo</option><option value="br-squad">Battle Royale · Squad</option><option value="strike-squad">Strike Squad · 4v4</option></select><select id="squadMap"><option value="ashfall">Ashfall City</option><option value="airdrop">Airdrop Warzone</option><option value="dockyard">Dockyard Harbor</option></select><button type="button" data-squad-mode>UPDATE MODE</button></div>` : ''}<div class="friends-grid">${Object.entries(this.squadState.members || {}).map(([uid, member]) => `<div class="friend-row"><b>${uid === this.authUser?.uid ? 'YOU' : esc(member.displayName || 'SQUADMATE')}</b><span>${member.ready ? 'READY' : 'NOT READY'} ${uid === this.squadState.hostUid ? ' · HOST' : ''}</span>${this.squadState.hostUid === this.authUser?.uid && uid !== this.authUser?.uid ? `<button data-kick-member="${esc(uid)}">REMOVE</button>` : ''}</div>`).join('')}</div><button type="button" data-squad-share>SHARE SQUAD LINK</button><button type="button" data-squad-ready="${this.squadState.members?.[this.authUser?.uid]?.ready ? 'false' : 'true'}">${this.squadState.members?.[this.authUser?.uid]?.ready ? 'NOT READY' : 'READY UP'}</button><button type="button" data-squad-leave>LEAVE SQUAD</button>` : `<p>No active squad.</p><button type="button" data-squad-create>CREATE SQUAD</button><div class="search-player-bar"><input id="squadCode" placeholder="SQUAD CODE"><button type="button" data-squad-join>JOIN</button></div>`}
        ${this.socialNotice ? `<p role="status">${esc(this.socialNotice)}</p>` : ''}
      </div>
      <div class="card friends-list-card"><h3>PRIVATE MATCH (CUSTOM ROOM)</h3><p>Free Private Rooms active for LAN &amp; Online PC play. Configure mode, map, HP, speed, jump, and optional password.</p><label>Mode <select id="roomMode"><option value="strike-squad">Clash Squad · 4v4</option><option value="br-squad">Battle Royale</option><option value="tdm">Team Deathmatch</option><option value="duel">1 vs 1 Duel</option><option value="ffa">Free For All</option></select></label><label>Map <select id="roomMap"><option value="ashfall">Ashfall City (BR)</option><option value="airdrop">Airdrop Warzone (BR)</option><option value="dockyard">Dockyard Harbor (Clash Squad)</option><option value="arena">Arena</option><option value="crossroads">Crossroads</option><option value="hangar">Hangar</option></select></label><label>Team size <select id="roomTeamSize"><option>1</option><option>2</option><option selected>4</option></select></label><label>Max players <input id="roomMaxPlayers" type="number" min="2" max="32" value="16"></label><label>Spectator slots <input id="roomSpectators" type="number" min="0" max="8" value="2"></label><label>Movement speed <input id="roomSpeed" type="number" min="0.75" max="1.25" step="0.05" value="1"></label><label>HP <input id="roomHp" type="number" min="100" max="300" step="25" value="200"></label><label>Jump height <input id="roomJump" type="number" min="0.75" max="1.25" step="0.05" value="1"></label><label>Password (optional) <input id="roomPassword" maxlength="32"></label><button type="button" data-room-create>CREATE PRIVATE MATCH</button>${(() => { const pr = this.game.multiplayer?.currentPrivateRoom; const code = pr?.code || this.createdRoomCode; return code ? `<div style="margin:10px 0;padding:10px;border:1px solid rgba(250,204,21,.4);border-radius:6px;"><p>ROOM CODE: <b data-private-code>${esc(code)}</b> (${pr?.members?.length || 1} in room) <button type="button" data-share-room>COPY CODE</button></p>${!pr || pr.hostId === this.game.multiplayer?.id ? `<button type="button" data-room-start>START PRIVATE MATCH</button>` : `<p>Waiting for room host to launch...</p>`}</div>` : ''; })()}<div class="search-player-bar"><input id="roomCode" placeholder="ROOM CODE (e.g. PRV-1234)"><input id="roomJoinPassword" placeholder="PASSWORD"><button type="button" data-room-join>JOIN</button></div>
      </div>
    </div>`;
  }

  eventsHtml() {
    const p = this.progression, d = p.data;
    const loadoutLocked = this.game.started;
    const periods = p.refreshEventPeriods();

    const today = d.lastLogin === new Date().toISOString().slice(0, 10);
    const canClaimDaily = p.canClaimDailyLogin();
    // When every Lucky Royale cosmetic is owned the guarantee can never be honoured, so the meter
    // must not keep advertising it with a permanently full 7/7 bar.
    const cosmeticPoolExhausted = !p.cosmeticsRemaining();

    const rewards7 = [
      { day: 1, name: 'Redline Protocol · KR-47', type: 'skin', perk: 'Epic Finish · 4% Recoil Reduction', icon: 'weapon', color: '#ff4d4d' },
      { day: 2, name: '+100 Ruby Diamonds', type: 'ruby', perk: 'Field Currency', icon: 'diamond', color: '#3fe0ff' },
      { day: 3, name: '+150 Ruby Diamonds', type: 'ruby', perk: 'Field Currency', icon: 'diamond', color: '#3fe0ff' },
      { day: 4, name: '+200 Ruby Diamonds', type: 'ruby', perk: 'Field Currency', icon: 'diamond', color: '#3fe0ff' },
      { day: 5, name: '+250 Ruby Diamonds', type: 'ruby', perk: '1 Free Draw Value', icon: 'diamond', color: '#a855f7' },
      { day: 6, name: '+350 Ruby Diamonds', type: 'ruby', perk: 'Field Currency', icon: 'diamond', color: '#3fe0ff' },
      { day: 7, name: 'Longwatch · WM-338', type: 'skin', perk: 'Apex Finish · 6% Faster ADS', icon: 'weapon', color: '#38bdf8' },
    ];

    const currentDayIndex = p.nextLoginDay();

    const skins = Object.values(EVENT_SKINS).map((skin) => {
      const owned = d.ownedSkins.includes(skin.id), equipped = d.equippedSkins[skin.weapon] === skin.id;
      const source = skin.id === 'redline_ak' ? 'DAY 1 LOGIN REWARD' : skin.id === 'longwatch_awm' ? 'DAY 7 LOGIN REWARD' : (skin.id === 'solar_flare_m4' || skin.id === 'cryo_alloy_mp5') ? 'OPERATION SOLAR FLARE' : 'LUCKY ROYALE REWARD';
      return `<article class="operation-skin" style="--skin-accent:${skin.color}"><div class="skin-mark">◆</div><div class="skin-copy"><small>${skin.rarity} ARMORY ISSUE · ${esc(skin.weaponName)}</small><h3>${esc(skin.name)}</h3><p>${esc(skin.perk)}</p></div><button type="button" data-equip-skin="${skin.id}" ${!owned || equipped || loadoutLocked ? 'disabled' : ''}>${equipped ? 'EQUIPPED' : loadoutLocked ? 'LOADOUT LOCKED' : owned ? 'EQUIP' : source}</button></article>`;
    }).join('');

    const outfits = Object.values(EVENT_OUTFITS).map((outfit) => {
      const owned = d.ownedOutfits.includes(outfit.id), equipped = d.equippedOutfit === outfit.id;
      return `<article class="operation-skin outfit-reward" style="--skin-accent:${outfit.color}"><div class="skin-mark">⬡</div><div class="skin-copy"><small>${outfit.rarity} OPERATOR KIT · COSTUME</small><h3>${esc(outfit.name)}</h3><p>${esc(outfit.perk)}</p></div><button type="button" data-equip-outfit="${outfit.id}" ${!owned || equipped ? 'disabled' : ''}>${equipped ? 'EQUIPPED' : owned ? 'EQUIP' : 'LUCKY ROYALE REWARD'}</button></article>`;
    }).join('');

    const curTab = this.eventsTab || 'draw';

    return `<section class="operations-page ff-events-screen" aria-label="Events and Lucky Royale">
      <!-- HEADER BACK BAR -->
      <div class="screen-back-bar">
        <button type="button" class="armory-back-btn" data-act="home">${ICONS.back} <span>LOBBY</span></button>
        <h2>EVENTS &amp; LUCKY ROYALE</h2>
        <div class="events-top-currency">
          <div class="ff-curr-item ff-diamond" data-act="lucky-royale" title="Ruby Diamonds Balance">
            <span class="ff-curr-ico">${ICONS.diamond}</span>
            <strong class="ff-curr-num" data-wallet-ruby>${formatCurrency(d.ruby)}</strong>
          </div>
        </div>
      </div>

      <!-- SECTION TABS -->
      <nav class="event-section-tabs" aria-label="Events and Lucky Royale Sections">
        <button type="button" class="${curTab === 'draw' ? 'active' : ''}" data-event-tab="draw">${ICONS.spin} LUCKY ROYALE</button>
        <button type="button" class="${curTab === 'requisition' ? 'active' : ''}" data-event-tab="requisition">${ICONS.calendar} DAILY CHECK-IN</button>
        <button type="button" class="${curTab === 'missions' ? 'active' : ''}" data-event-tab="missions">${ICONS.trophy} MISSIONS</button>
        <button type="button" class="${curTab === 'armory' ? 'active' : ''}" data-event-tab="armory">${ICONS.armory} WEAPON TRIALS</button>
      </nav>

      <div class="weekly-event-banner">
        <img class="weekly-event-art" src="${esc(WEEKLY_EVENT.banner)}" alt="${esc(WEEKLY_EVENT.name)} Banner">
        <div class="weekly-event-copy">
          <small>${esc(WEEKLY_EVENT.tagline)}</small>
          <h3>${esc(WEEKLY_EVENT.name)}</h3>
          <p>${esc(WEEKLY_EVENT.detail)}</p>
        </div>
      </div>

      <!-- TAB 1: LUCKY ROYALE -->
      ${curTab === 'draw' ? `
        <div class="lucky-royale-stage" id="luckyRoyaleStage">
          <!-- WHEEL COLUMN -->
          <div class="lucky-wheel-column">
            <div class="lucky-wheel-frame">
              <div class="lucky-royale-needle" title="Target Needle">
                <svg viewBox="0 0 32 42" width="32" height="42">
                  <polygon points="16,40 3,4 29,4" fill="#ffc83d" stroke="#ffffff" stroke-width="2"/>
                  <circle cx="16" cy="12" r="5" fill="#14181b" stroke="#ffc83d" stroke-width="1.8"/>
                </svg>
              </div>
              ${this._renderLuckyWheelSvg()}
            </div>
            <div class="lucky-wheel-glow-podium"></div>
          </div>

          <!-- CONTROLS COLUMN -->
          <div class="lucky-controls-column">
            <div class="lucky-banner-header">
              <small>OPERATION NIGHTGLASS · LIMITED WEAPON ROYALE</small>
              <h1>LUCKY <b>ROYALE</b></h1>
              <p>Spin for the legendary <b>Ironveil KR-47</b>, <b>Nightglass Recon</b> uniform, or Ruby diamond caches. 100% earned in-game currency.</p>
            </div>

            <!-- LUCKY METER / PITY BAR -->
            <div class="lucky-meter-card">
              <div class="lucky-meter-header">
                <div>
                  <span class="lucky-meter-title">LUCKY METER</span>
                  <small>${cosmeticPoolExhausted
                    ? 'All Lucky Royale cosmetics collected — every spin now pays Ruby or converts a duplicate.'
                    : 'Unowned cosmetic guaranteed after 7 currency results'}</small>
                </div>
                <strong class="lucky-meter-score">${cosmeticPoolExhausted ? 'MAXED' : `${d.pity || 0} / 7`}</strong>
              </div>
              <div class="lucky-meter-track">
                <div class="lucky-meter-fill" style="width: ${cosmeticPoolExhausted ? 100 : ((d.pity || 0) / 7) * 100}%"></div>
              </div>
            </div>

            ${this.eventNotice ? `<div class="lucky-notice-box" role="status">${esc(this.eventNotice)}</div>` : ''}

            <div class="lucky-draw-actions event-token-draw">
              <button type="button" class="lucky-action-btn btn-single" data-action-spin="event" ${d.eventTokens < EVENT_SPIN_COST || this._isSpinning ? 'disabled' : ''}>
                <span class="btn-spin-sheen"></span>
                <span class="btn-spin-text">${this._isSpinning ? 'SPINNING' : 'SPIN FOR REWARDS'}</span>
                <small class="btn-spin-cost">▣ ${EVENT_SPIN_COST} EARNED TOKENS · ${d.eventTokens} AVAILABLE</small>
              </button>
              <p class="event-token-note">Complete match missions to earn tokens. Regular spins use equal odds across ten sectors; after seven currency results, the next spin guarantees an unowned cosmetic. Duplicate cosmetics convert to Ruby. No paid spins.${cosmeticPoolExhausted ? ' You already own every cosmetic on the wheel, so the Lucky Meter is retired.' : ''}</p>
            </div>

            <!-- ODDS & REWARDS PREVIEW -->
            <div class="lucky-odds-card">
              <div class="lucky-odds-head">
                <small>REQUISITION PRIZE POOL &amp; ODDS</small>
                <span>▣ ${d.eventTokens} EVENT TOKENS · GUARANTEED PROGRESS</span>
              </div>
              <div class="lucky-odds-grid event-prize-grid">
                ${EVENT_WHEEL_SECTORS.map((sector) => `<div class="odds-row"><span>10%</span><strong>${esc(sector.label)}</strong><small>${sector.type === 'ruby' ? 'Ruby reserve' : 'Permanent cosmetic reward'}</small></div>`).join('')}
              </div>
            </div>
          </div>
        </div>
      ` : ''}

      <!-- TAB 2: DAILY CHECK-IN -->
      ${curTab === 'requisition' ? `
        <div class="requisition-stage">
          <div class="requisition-banner">
            <div>
              <small>7-DAY RECURRING PROGRAM</small>
              <h2>DAILY LOGIN <b>REQUISITION</b></h2>
              <p>Sign in each UTC day to advance your streak. Receive two permanent weapon finishes and up to 1,050 Ruby diamonds.</p>
            </div>
            <div class="streak-badge-card">
              <span class="streak-number">${d.loginStreak || 0}</span>
              <span class="streak-label">DAY STREAK</span>
            </div>
          </div>

          <div class="login-cards-grid">
            ${rewards7.map((r) => {
              const day = r.day;
              const isPast = day < currentDayIndex;
              const isToday = day === currentDayIndex;
              const isCompleted = isPast || (isToday && !canClaimDaily);
              const isReady = isToday && canClaimDaily;
              return `
                <div class="login-day-card ${isCompleted ? 'claimed' : ''} ${isReady ? 'ready' : ''} ${r.type === 'skin' ? 'skin-day' : ''}" style="--day-color: ${r.color}">
                  <div class="login-day-header">
                    <span>DAY ${day}</span>
                    <strong class="day-chip">${isCompleted ? 'CLAIMED' : isReady ? 'READY' : 'LOCKED'}</strong>
                  </div>
                  <div class="login-day-icon">
                    ${r.type === 'skin' ? ICONS.weapon || ICONS.armory : ICONS.diamond}
                  </div>
                  <strong class="login-day-title">${esc(r.name)}</strong>
                  <small class="login-day-perk">${esc(r.perk)}</small>
                </div>
              `;
            }).join('')}
          </div>

          <div class="requisition-claim-bar">
            <button type="button" class="btn-claim-daily ${canClaimDaily ? 'ready' : 'claimed'}" data-claim-daily ${!canClaimDaily ? 'disabled' : ''}>
              ${canClaimDaily ? `CLAIM DAY ${currentDayIndex} REQUISITION (+${rewards7[currentDayIndex - 1]?.name || 'REWARD'})` : '✓ TODAY’S REQUISITION HAS BEEN CLAIMED'}
            </button>
            <span class="requisition-reset-hint">Next requisition unlocks at 00:00 UTC.</span>
          </div>
        </div>
      ` : ''}

      <!-- TAB 3: MISSIONS & OPERATIONS -->
      ${curTab === 'missions' ? `
        <div class="missions-stage">
          <div class="missions-head">
            <div>
              <small>FIELD OPERATIONS &amp; TACTICAL TARGETS</small>
              <h2>ACTIVE <b>MISSIONS</b></h2>
              <p>Complete match objectives, claim event tokens, and use them in the Field Draw.</p>
            </div>
          </div>

          <div class="missions-list">
            ${EVENT_MISSIONS.map((m) => {
              const state = p.mission(m.id);
              const isDone = state.progress >= state.target;
              const isClaimed = state.claimed;
              return `
                <article class="mission-card ${isClaimed ? 'claimed' : isDone ? 'ready' : ''}">
                  <div class="mission-meta">
                    <span class="mission-cat-tag">${esc(m.category.toUpperCase())}</span>
                    <h3 class="mission-title">${esc(m.title)}</h3>
                    <p class="mission-desc">${esc(m.description)}</p>
                    <div class="mission-progress-bar">
                      <div class="mission-progress-fill" style="width: ${Math.min(100, (state.progress / m.target) * 100)}%"></div>
                    </div>
                    <span class="mission-progress-text">${state.progress} / ${m.target} ${m.metric.toUpperCase()} · <b data-event-countdown="${m.category === 'daily' ? periods.nextDailyAt : m.category === 'weekly' ? periods.nextWeeklyAt : periods.seasonEndsAt}">--:--:--</b> LEFT</span>
                  </div>
                  <div class="mission-action-col">
                    <span class="mission-reward-val">▣ +${m.tokens} EVENT TOKENS</span>
                    <button type="button" class="btn-claim-mission ${isDone && !isClaimed ? 'active' : ''}" data-claim-mission="${m.id}" ${!isDone || isClaimed ? 'disabled' : ''}>
                      ${isClaimed ? 'CLAIMED' : isDone ? 'CLAIM REWARD' : 'IN PROGRESS'}
                    </button>
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        </div>
      ` : ''}

      <!-- TAB 4: WEAPON TRIALS & ARMORY -->
      ${curTab === 'armory' ? `
        <div class="trials-stage">
          <div class="trials-head">
            <div>
              <small>EVENT WEAPONS &amp; UNIFORMS</small>
              <h2>WEAPON <b>TRIALS</b></h2>
              <p>Permanent finishes, outfits, banners and emotes earned through login rewards and the Field Draw.</p>
            </div>
            <span>${d.ownedSkins.length + d.ownedOutfits.length + d.ownedCosmetics.length} ITEMS SECURED</span>
          </div>

          <div class="operation-skins">
            ${skins}
            ${outfits}
            ${Object.values(EVENT_COSMETICS).map((item) => `<article class="operation-skin outfit-reward" style="--skin-accent:${item.color}"><div class="skin-mark">${item.type === 'banner' ? '01' : '02'}</div><div class="skin-copy"><small>${item.rarity} ${item.type.toUpperCase()} · COSMETIC</small><h3>${esc(item.name)}</h3><p>No combat advantage.</p></div><button type="button" data-equip-cosmetic="${item.id}" ${!d.ownedCosmetics.includes(item.id) || d.equippedCosmetics[item.type] === item.id ? 'disabled' : ''}>${d.equippedCosmetics[item.type] === item.id ? 'EQUIPPED' : d.ownedCosmetics.includes(item.id) ? 'EQUIP' : 'FIELD DRAW REWARD'}</button></article>`).join('')}
          </div>
        </div>
      ` : ''}

    </section>`;
  }

  _renderLuckyWheelSvg() {
    const sectors = EVENT_WHEEL_SECTORS;
    const cx = 180, cy = 180, r = 168, innerR = 46;
    const anglePerSector = 360 / sectors.length;
    // The SVG is rebuilt on every render, so the rotation the player last saw has to be written
    // back onto the new element. Without this the wheel snapped back to 0° whenever the page was
    // re-rendered (switching tabs, claiming a mission, ...) and the next spin jumped.
    const rotation = this._wheelCurrentRotation || 0;
    const rotateStyle = rotation ? ` style="transform: rotate(${rotation}deg);"` : '';
    const colors = ['#c49b55', '#3b5358', '#b85640', '#52656a', '#829092', '#435257', '#72b6c7', '#8c947e', '#c3a36a', '#34454a'];
    let paths = '', labels = '';
    for (let i = 0; i < sectors.length; i++) {
      const sector = sectors[i];
      const startDeg = i * anglePerSector - anglePerSector / 2 - 90;
      const endDeg = i * anglePerSector + anglePerSector / 2 - 90;
      const point = (radius, degrees) => {
        const radians = degrees * Math.PI / 180;
        return [cx + radius * Math.cos(radians), cy + radius * Math.sin(radians)];
      };
      const [x1,y1] = point(r,startDeg), [x2,y2] = point(r,endDeg);
      const [xi1,yi1] = point(innerR,startDeg), [xi2,yi2] = point(innerR,endDeg);
      const d = `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)} L ${xi2.toFixed(2)} ${yi2.toFixed(2)} A ${innerR} ${innerR} 0 0 0 ${xi1.toFixed(2)} ${yi1.toFixed(2)} Z`;
      const owned = sector.type === 'skin' ? this.progression.data.ownedSkins.includes(sector.id)
        : sector.type === 'outfit' ? this.progression.data.ownedOutfits.includes(sector.id)
          : sector.type === 'cosmetic' ? this.progression.data.ownedCosmetics.includes(sector.id) : false;
      const duplicateRuby = sector.type === 'cosmetic' ? 300 : 500;
      const label = owned ? `+${duplicateRuby} RUBY*` : sector.label;
      paths += `<path class="wheel-sector wheel-sector-${i}" d="${d}" fill="${colors[i]}" stroke="rgba(229, 196, 127, 0.55)" stroke-width="1.5" data-sector-index="${i}" />`;
      labels += `<g class="wheel-label-group" transform="rotate(${i * anglePerSector}, ${cx}, ${cy})"><text x="${cx}" y="42" text-anchor="middle" font-family="'Rajdhani', sans-serif" font-weight="900" font-size="10.5" fill="#f5e6bd" letter-spacing="0.04em">${esc(label)}</text><text x="${cx}" y="56" text-anchor="middle" font-family="'Barlow Condensed', sans-serif" font-weight="700" font-size="8.5" fill="rgba(255,255,255,.75)">${sector.type === 'ruby' || owned ? 'FIELD CURRENCY' : 'COSMETIC REWARD'}</text><circle cx="${cx}" cy="68" r="3" fill="${colors[i]}" opacity=".9"/></g>`;
    }
    let studs = '';
    for (let j = 0; j < 20; j++) {
      const [x,y] = [cx + 173 * Math.cos((j * 18 - 90) * Math.PI / 180), cy + 173 * Math.sin((j * 18 - 90) * Math.PI / 180)];
      studs += `<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="2.2" fill="${j % 2 === 0 ? '#d4b15d' : '#ffffff'}"/>`;
    }
    return `<svg class="lucky-royale-wheel-svg"${rotateStyle} viewBox="0 0 360 360" width="360" height="360" aria-label="Ten sector earned event reward wheel"><defs><radialGradient id="hubGrad" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#2a3339"/><stop offset="85%" stop-color="#14181b"/><stop offset="100%" stop-color="#0b0e10"/></radialGradient><filter id="goldGlow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="3" result="blur"/><feComposite in="SourceGraphic" in2="blur" operator="over"/></filter></defs><circle cx="${cx}" cy="${cy}" r="178" fill="#0d1113" stroke="rgba(201,151,56,.6)" stroke-width="2"/><circle cx="${cx}" cy="${cy}" r="172" fill="#14191c" stroke="#d4b15d" stroke-width="2"/>${studs}<g class="wheel-sectors-group">${paths}</g><g class="wheel-labels-group">${labels}</g><circle cx="${cx}" cy="${cy}" r="46" fill="url(#hubGrad)" stroke="#d4b15d" stroke-width="2.5" filter="url(#goldGlow)"/><circle cx="${cx}" cy="${cy}" r="38" fill="#13171a" stroke="rgba(212,177,93,.4)" stroke-width="1.5"/><text x="${cx}" y="174" text-anchor="middle" font-family="'Rajdhani',sans-serif" font-weight="900" font-size="11" fill="#d4b15d">FIELD</text><text x="${cx}" y="190" text-anchor="middle" font-family="'Rajdhani',sans-serif" font-weight="900" font-size="11" fill="#fff">DRAW</text></svg>`;
  }

  async _triggerLuckySpin() {
    if (this._isSpinning) return;
    const result = this.progression.spin();
    if (result.error) { this.eventNotice = result.error; this.showRubyToast(0, result.error.toUpperCase()); return; }
    this._isSpinning = true;
    const button = this.main.querySelector('[data-action-spin]');
    if (button) { button.disabled = true; button.classList.add('spinning'); }
    const wheel = this.main.querySelector('.lucky-royale-wheel-svg');
    const targetIndex = result.sectorIndex;
    const current = this._wheelCurrentRotation || 0;
    const modulo = ((current % 360) + 360) % 360;
    const desired = ((360 - targetIndex * 36) % 360 + 360) % 360;
    const delta = (desired - modulo + 360) % 360;
    const rotation = current + 6 * 360 + delta;
    this._wheelCurrentRotation = rotation;
    if (wheel) { wheel.style.transition = 'transform 4.8s cubic-bezier(0.12, 0.82, 0.22, 1)'; wheel.style.transform = `rotate(${rotation}deg)`; }
    await new Promise((resolve) => setTimeout(resolve, 4950));
    this._isSpinning = false;
    this.game.audio?.ui('streak');
    wheel?.querySelector(`.wheel-sector-${targetIndex}`)?.classList.add('winning-pulse');
    if (result.prize.type === 'outfit') this.game.lobby?.setOutfit(this.progression.data.equippedOutfit);
    this._showLuckyRewardModal({ prize: result.prize, is10: false });
  }

  _showLuckyRewardModal(result) {
    const is10 = Array.isArray(result.results);
    const bestPrize = is10 ? result.bestPrize : result.prize;

    let title, rarity, color, perk;
    if (bestPrize.type === 'skin') {
      const skin = EVENT_SKINS[bestPrize.id] || { name: 'ARMORY SKIN', rarity: 'EPIC', color: '#ff4d4d', perk: 'Exclusive Weapon Finish' };
      title = skin.name;
      rarity = skin.rarity;
      color = skin.color;
      perk = skin.perk;
    } else if (bestPrize.type === 'outfit') {
      const outfit = EVENT_OUTFITS[bestPrize.id] || { name: 'OPERATOR UNIFORM', rarity: 'ELITE', color: '#a0aab0', perk: 'Operator Kit' };
      title = outfit.name;
      rarity = outfit.rarity;
      color = outfit.color;
      perk = outfit.perk;
    } else if (bestPrize.type === 'cosmetic') {
      const cosmetic = EVENT_COSMETICS[bestPrize.id];
      title = cosmetic?.name || 'FIELD COSMETIC';
      rarity = cosmetic?.rarity || 'ELITE';
      color = cosmetic?.color || '#c3a36a';
      perk = `${cosmetic?.type || 'cosmetic'} secured · no combat advantage`;
    } else if (bestPrize.duplicate) {
      title = `+${bestPrize.amount} RUBY`;
      rarity = 'DUPLICATE CONVERTED';
      color = '#3fe0ff';
      perk = `Already owned · Converted to ${bestPrize.amount} Ruby`;
    } else {
      title = `+${formatCurrency(bestPrize.amount)} RUBY`;
      rarity = bestPrize.amount >= 1000 ? 'JACKPOT' : bestPrize.amount >= 250 ? 'EPIC' : 'TACTICAL CACHE';
      color = bestPrize.amount >= 1000 ? '#facc15' : '#3fe0ff';
      perk = 'Credited directly to your wallet';
    }

    const modal = document.createElement('div');
    modal.className = 'lucky-reward-modal-backdrop';
    modal.id = 'luckyRewardModal';
    modal.innerHTML = `
      <div class="lucky-reward-card" style="--reward-color: ${color}">
        <div class="reward-sunburst"></div>
        <div class="reward-card-top">
          <span class="reward-badge-rarity">${esc(rarity)}</span>
          <span class="reward-badge-type">${is10 ? '10x LUCKY ROYALE' : 'LUCKY ROYALE REWARD'}</span>
        </div>
        <div class="reward-preview-stage">
          <div class="reward-icon-halo"></div>
          <div class="reward-primary-icon">
            ${bestPrize.type === 'skin' ? ICONS.weapon || ICONS.armory : bestPrize.type === 'outfit' ? ICONS.friends : bestPrize.type === 'cosmetic' ? ICONS.calendar : ICONS.diamond}
          </div>
        </div>
        <div class="reward-details">
          <h2 class="reward-title">${esc(title)}</h2>
          <p class="reward-perk">${esc(perk)}</p>
          <div class="reward-wallet-status">
            <span>UPDATED WALLET:</span>
            <strong>◆ ${formatCurrency(this.progression.data.ruby)} RUBY</strong>
          </div>
        </div>

        ${is10 ? `
          <div class="reward-grid-10">
            ${result.results.map((r, i) => {
              const p = r.prize;
              // Cosmetic prizes have no `amount`; without this branch they rendered as "+undefined Ruby".
              const name = p.type === 'skin' ? (EVENT_SKINS[p.id]?.name || 'Skin')
                : p.type === 'outfit' ? (EVENT_OUTFITS[p.id]?.name || 'Outfit')
                : p.type === 'cosmetic' ? (EVENT_COSMETICS[p.id]?.name || 'Cosmetic')
                : `+${p.amount ?? 0} Ruby`;
              const isHigh = p.type === 'skin' || p.type === 'outfit' || p.type === 'cosmetic' || (p.amount ?? 0) >= 1000;
              return `<div class="reward-grid-item ${isHigh ? 'highlight' : ''}">
                <small>#${i + 1}</small>
                <span>${esc(name)}</span>
              </div>`;
            }).join('')}
          </div>
        ` : ''}

        <div class="reward-actions">
          ${bestPrize.type === 'skin' ? `<button type="button" class="reward-btn primary" data-modal-equip-skin="${bestPrize.id}">EQUIP IN LOADOUT</button>` : ''}
          ${bestPrize.type === 'outfit' ? `<button type="button" class="reward-btn primary" data-modal-equip-outfit="${bestPrize.id}">EQUIP OUTFIT</button>` : ''}
          ${bestPrize.type === 'cosmetic' ? `<button type="button" class="reward-btn primary" data-modal-equip-cosmetic="${bestPrize.id}">EQUIP COSMETIC</button>` : ''}
          <button type="button" class="reward-btn secondary" data-modal-close>CLAIM &amp; CONTINUE</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    const closeModal = () => {
      modal.remove();
      this.renderPage();
    };

    modal.querySelector('[data-modal-close]')?.addEventListener('click', closeModal);
    modal.querySelector('[data-modal-equip-skin]')?.addEventListener('click', () => {
      this.progression.equipSkin(bestPrize.id);
      this.game.applyLoadoutChange?.();
      this.showRubyToast(0, `${title} EQUIPPED`);
      closeModal();
    });
    modal.querySelector('[data-modal-equip-cosmetic]')?.addEventListener('click', () => {
      this.progression.equipCosmetic(bestPrize.id);
      this.showRubyToast(0, `${title} EQUIPPED`);
      closeModal();
    });
    modal.querySelector('[data-modal-equip-outfit]')?.addEventListener('click', () => {
      this.progression.equipOutfit(bestPrize.id);
      this.game.lobby?.setOutfit(bestPrize.id);
      this.showRubyToast(0, `${title} EQUIPPED`);
      closeModal();
    });
  }

  showRubyToast(amount, label = 'ELIMINATION REQUISITION') {
    let toast = document.getElementById('progressionToast');
    if (!toast) { toast = document.createElement('div'); toast.id = 'progressionToast'; toast.className = 'progression-toast'; document.body.appendChild(toast); }
    toast.textContent = amount ? `◆ +${amount} RUBY · ${label}` : `◆ ${label}`;
    toast.classList.add('visible');
    clearTimeout(this._progressionToastTimer);
    this._progressionToastTimer = setTimeout(() => toast.classList.remove('visible'), 2800);
  }

  controlsHtml() {
    const k = (keys, desc) => `<div class="krow"><span class="keys">${keys.split(' ').map((key) => `<kbd>${key}</kbd>`).join('')}</span><span>${desc}</span></div>`;
    const cursorKey = CURSOR_KEYS.find((c) => c.code === this.s.cursorKey)?.label || 'LEFT ALT';
    const cursorMode = this.s.cursorMode === 'toggle' ? 'Toggle' : 'Hold';
    return `<div class="screen-subpage">
      <div class="screen-back-bar">
        <button type="button" class="armory-back-btn" data-act="home">${ICONS.back} <span>LOBBY</span></button>
        <h2>CONTROLS & TACTICAL FIELD NOTES</h2>
      </div>
      <div class="card"><h3>Movement & Combat</h3><div class="kgrid">
        <div>${k('W A S D', 'Move')}${k('Mouse', 'Look')}${k('LMB', 'Fire')}${k('RMB', 'Aim down sights')}
        ${k('Shift', 'Sprint · double-tap tactical sprint · hold breath when scoped')}${k('Space', 'Jump · vault · mantle')}
        ${k('C', 'Crouch · while sprinting: slide')}${k('Alt', 'Slow walk (silent)')}${k('Q E', 'Lean left / right')}</div>
        <div>${k('R', 'Reload (tactical keeps one chambered)')}${k('B', 'Fire mode')}${k('1 2', 'Primary / secondary (or wheel)')}
        ${k('V', 'Melee · backstab kills')}${k('G', 'Frag grenade · hold to cook')}${k('I', 'Inspect weapon')}${k('L', 'Toggle laser')}
        ${k('Tab', 'Scoreboard')}${k('Esc', 'Pause')}</div>
      </div>
      <div class="card cursor-controls-card"><h3>In-match cursor</h3>
        <div class="krow"><span class="keys"><kbd>${cursorKey}</kbd></span><span>${cursorMode} — summons the mouse arrow so you can click HUD buttons, the map, inventory and chat.</span></div>
      </div></div>
      <div class="card"><h3>Field notes</h3><div class="notes">
        <p>Bullets are simulated projectiles with travel time and drop. Wood, plaster and thin metal can be shot through; concrete and brick stop rounds.</p>
        <p>Tactical reloads are faster and keep a round chambered. Sprinting lowers your weapon — there is a short sprint-to-fire delay.</p>
        <p>Bots hear unsuppressed gunfire and footsteps; walk or crouch to stay quiet. Four kills without dying calls in a UAV.</p>
      </div></div>
    </div>`;
  }

  creditsHtml() {
    const c = (what, who) => `<div class="cr"><b>${what}</b><span>${who}</span></div>`;
    return `<div class="screen-subpage">
      <div class="screen-back-bar">
        <button type="button" class="armory-back-btn" data-act="home">${ICONS.back} <span>LOBBY</span></button>
        <h2>ASSETS & CREDITS</h2>
      </div>
      <div class="card"><h3>Credits</h3><div class="credits">
        ${c('Weapons & Attachments', 'Sketchfab CC BY 4.0 & Fab FPS Template licenced assets')}
        ${c('Soldiers & Bots', 'BAMEN, 1799danly, 100STYLE & Quaternius — CC BY 4.0')}
        ${c('Audio & Foley', 'The Free Firearm Sound Library & Kenney — CC0')}
        ${c('Upscaling & Graphics', 'AMD FidelityFX FSR 1 (EASU/RCAS) — MIT')}
        ${c('Fonts', 'Rajdhani, Barlow Condensed — SIL OFL')}
      </div></div>
    </div>`;
  }

  settingsHtml() {
    const s = this.s;
    const range = (key, label, min, max, step, fmt = (v) => v) => `<label>${label}</label><div class="rng"><input type="range" data-set="${key}" min="${min}" max="${max}" step="${step}" value="${s[key]}" style="--p:${((s[key] - min) / (max - min)) * 100}%"></div><span class="val" data-val="${key}">${fmt(s[key])}</span>`;
    const check = (key, label) => `<label>${label}</label><label class="tog"><input type="checkbox" data-set="${key}" ${s[key] ? 'checked' : ''}><i></i></label><span></span>`;
    const sel = (key, label, opts) => `<label>${label}</label><div class="seg">${opts.map(([v, t]) => `<button class="${String(s[key]) === String(v) ? 'on' : ''}" data-seg="${key}" data-v="${v}">${t}</button>`).join('')}</div><span></span>`;
    return `<div class="screen-subpage">
      <div class="screen-back-bar">
        <button type="button" class="armory-back-btn" data-act="home">${ICONS.back} <span>LOBBY</span></button>
        <h2>SETTINGS</h2>
      </div>
      <div class="card"><h3>Mouse</h3><div class="opts">
        ${range('sensitivity', 'Sensitivity', 0.2, 6, 0.05)}${range('adsSensMult', 'ADS sens multiplier', 0.3, 2, 0.05)}
        ${check('invertY', 'Invert Y')}${check('toggleAds', 'Toggle ADS')}${check('holdCrouch', 'Hold to crouch')}
      </div></div>
      <div class="card"><h3>In-Match Cursor</h3><div class="opts">
        <label>Cursor mode</label><div class="seg">${[['hold', 'Hold'], ['toggle', 'Toggle']].map(([v, t]) => `<button class="${s.cursorMode === v ? 'on' : ''}" data-seg="cursorMode" data-v="${v}">${t}</button>`).join('')}</div><span></span>
        <label>Summon key</label><div class="seg cursor-key-seg">${CURSOR_KEYS.map((k) => `<button class="${s.cursorKey === k.code ? 'on' : ''}" data-cursor-key="${k.code}" title="Rebind the cursor summon key">${k.label}</button>`).join('')}</div><span></span>
        ${range('cursorSensitivity', 'Cursor sensitivity', 0.25, 3, 0.05)}
        ${range('cursorSize', 'Cursor size', 0.5, 2, 0.05, (v) => Math.round(v * 100) + '%')}
        <label>Custom HUD</label><div class="seg"><button data-act="hud-editor">CUSTOMIZE HUD…</button></div><span></span>
      </div></div>
      <div class="card"><h3>Video</h3><div class="opts">
        <label>Platform mode</label><div class="seg">${[['auto', 'Auto'], ['pc', 'PC'], ['mobile', 'Mobile']].map(([v, t]) => `<button class="${getSavedDeviceChoice() === v ? 'on' : ''}" data-seg="platformMode" data-v="${v}">${t}</button>`).join('')}</div><span></span>
        ${range('fov', 'Field of view', 70, 120, 1)}${range('viewmodelFov', 'Viewmodel FOV', 40, 70, 1)}
        ${sel('quality', 'Quality', [[0, 'Low'], [1, 'Medium'], [2, 'High'], [3, 'Ultra']])}
        ${sel('fxQuality', 'Visual effects', [[0, 'Low'], [1, 'Medium'], [2, 'High'], [3, 'Ultra']])}
        ${range('fxIntensity', 'Effects intensity', 0, 1.5, 0.05, (v) => Math.round(v * 100) + '%')}
        ${check('fxTracers', 'Bullet tracers')}${check('fxMuzzle', 'Muzzle flash')}${check('fxCasings', 'Shell casings')}
        ${check('fxShake', 'Screen shake')}${check('fxTeamColors', 'Team-coloured tracers')}${check('fxNearMiss', 'Near-miss indicator')}
        ${sel('upscaling', 'Upscaling (FSR 1)', [['off', 'Off'], ['quality', 'Quality'], ['balanced', 'Balanced'], ['performance', 'Performance'], ['dynamic', 'Dynamic']])}
        ${range('sharpness', 'Sharpness', 0, 1, 0.05, (v) => Math.round(v * 100) + '%')}
        <label>Render resolution</label><span class="val resinfo" data-resinfo>${this.resInfo()}</span><span></span>
        ${range('renderScale', 'Render scale (upscaling off)', 0.5, 1, 0.05, (v) => Math.round(v * 100) + '%')}
        ${check('fpsCounter', 'Show FPS')}${check('dynamicRes', 'Dynamic resolution')}${check('adaptiveQuality', 'Adaptive quality')}${check('reduceMotion', 'Reduce camera motion')}
        <label>Graphics benchmark</label><div class="seg"><button data-bench>Run graphics benchmark</button></div><span></span>
        <label>Crosshair colour</label><div class="swatches">${['#ffffff', '#7dff6a', '#3fe0ff', '#ffd23f', '#ff4df0'].map((c) => `<button class="${s.crosshairColor === c ? 'on' : ''}" data-color="${c}" style="--c:${c}"></button>`).join('')}</div><span></span>
      </div></div>
      <div class="card"><h3>Audio</h3><div class="opts">${range('volume', 'Master volume', 0, 1, 0.01, (v) => Math.round(v * 100))}</div></div>
      <div class="card"><h3>Match</h3><div class="opts">
        ${sel('botDifficulty', 'Bot difficulty', Object.entries(DIFFICULTY).map(([k, d]) => [k, d.label]))}
        ${range('botCount', 'Bots per team', 1, 8, 1)}
        ${check('godMode', 'Practice: invulnerable')}
      </div></div>
    </div>`;
  }

  resInfo() {
    const R = this.game.renderer, i = R?.internalSize, o = R?.outputSize;
    if (!i || !o) return '';
    const up = i.w !== o.w || i.h !== o.h;
    const mode = { off: 'native', quality: 'FSR Quality', balanced: 'FSR Balanced', performance: 'FSR Performance', dynamic: 'FSR Dynamic' }[R.upscaling] || '';
    return up ? `${i.w}×${i.h} → ${o.w}×${o.h} · ${mode}` : `${o.w}×${o.h} · ${R.upscaling === 'off' ? 'native' : mode + ' (100%)'}`;
  }

  bindPage() {
    const m = this.main, s = this.s, g = this.game;

    m.querySelectorAll('[data-dismiss-nightglass]').forEach((button) => button.addEventListener('click', () => button.closest('.nightglass-arrival')?.remove()));

    // Events & Lucky Royale Tab Navigation.
    // Tiles that ALSO carry a data-act attribute (the lobby's MISSIONS / EVENTS shortcuts) are
    // handled by the delegated #menu listener above, which already selects the tab, plays the
    // click sound and navigates. Binding them here as well ran the click handler twice: the
    // sound played twice and the page was rendered twice per click.
    m.querySelectorAll('[data-event-tab]:not([data-act])').forEach((button) => button.addEventListener('click', () => {
      this.eventsTab = button.dataset.eventTab;
      g.audio?.ui('click');
      this.renderPage();
    }));

    // Earned-token event draw
    m.querySelectorAll('[data-action-spin]').forEach((button) => button.addEventListener('click', () => {
      this._triggerLuckySpin();
    }));

    // Daily Requisition Claim
    m.querySelectorAll('[data-claim-daily]').forEach((button) => button.addEventListener('click', () => {
      const res = this.progression.claimDailyLogin();
      if (res.error) {
        this.showRubyToast(0, res.error.toUpperCase());
      } else {
        const reward = res.reward;
        const label = reward.type === 'skin' ? `${EVENT_SKINS[reward.id]?.name || 'WEAPON FINISH'} UNLOCKED` : `+${reward.amount} RUBY CLAIMED`;
        this.showRubyToast(reward.type === 'ruby' ? reward.amount : 0, label);
        g.audio?.ui('streak');
        this.renderPage();
      }
    }));

    // Mission Claim
    m.querySelectorAll('[data-claim-mission]').forEach((button) => button.addEventListener('click', () => {
      const id = button.dataset.claimMission;
      const res = this.progression.claimMission(id);
      if (res.error) {
        this.showRubyToast(0, res.error.toUpperCase());
      } else {
        const extra = res.bonusItems?.length ? ' + SOLAR FLARE REWARDS' : '';
        this.showRubyToast(0, `+${res.tokens} EVENT TOKENS${extra} SECURED`);
        g.audio?.ui('streak');
        this.renderPage();
      }
    }));

    m.querySelectorAll('[data-equip-cosmetic]').forEach((button) => button.addEventListener('click', () => {
      const id = button.dataset.equipCosmetic;
      if (!this.progression.equipCosmetic(id)) return;
      this.showRubyToast(0, `${EVENT_COSMETICS[id]?.name || 'FIELD COSMETIC'} EQUIPPED`);
      g.audio?.ui('click');
      this.renderPage();
    }));

    // Elite Pass: claim a reward cell / upgrade to the premium track.
    m.querySelectorAll('[data-pass-claim]').forEach((button) => button.addEventListener('click', () => {
      const [tier, track] = button.dataset.passClaim.split(':');
      const res = this.progression.claimPassReward(tier, track);
      if (res.error) {
        this.showRubyToast(0, res.error.toUpperCase());
        return;
      }
      const prize = res.prize;
      const name = EVENT_SKINS[prize.id]?.name || EVENT_OUTFITS[prize.id]?.name || EVENT_COSMETICS[prize.id]?.name;
      const label = prize.type === 'ruby' ? `+${formatCurrency(prize.amount)} RUBY CLAIMED`
        : prize.type === 'tokens' ? `+${prize.amount} EVENT TOKENS CLAIMED`
          : `${(name || 'REWARD').toUpperCase()} UNLOCKED`;
      this.showRubyToast(prize.type === 'ruby' ? prize.amount : 0, label);
      g.audio?.ui('streak');
      this.renderPage();
    }));

    m.querySelector('[data-pass-buy]')?.addEventListener('click', () => {
      const res = this.progression.buyPremiumPass();
      if (res.error) {
        this.showRubyToast(0, res.error.toUpperCase());
        return;
      }
      this.showRubyToast(0, 'PREMIUM ELITE PASS ACTIVATED');
      g.audio?.ui('streak');
      this.renderPage();
    });

    if (this.page === 'gunsmith') {
      this._mountGunPreview(this.gsWeapon || s.loadout.primary);
    }

    // Lobby Center 360 Drag Listener
    const lobbyDrag = m.querySelector('[data-lobby-drag]');
    if (lobbyDrag) {
      let isLobbyDragging = false;
      let prevLX = 0;
      lobbyDrag.addEventListener('pointerdown', (e) => {
        isLobbyDragging = true;
        prevLX = e.clientX;
        lobbyDrag.setPointerCapture?.(e.pointerId);
      });
      lobbyDrag.addEventListener('pointermove', (e) => {
        if (!isLobbyDragging) return;
        const dx = e.clientX - prevLX;
        prevLX = e.clientX;
        g.lobby?.rotate(dx * 0.012);
      });
      const stopLobbyDrag = (e) => {
        if (!isLobbyDragging) return;
        isLobbyDragging = false;
        try { lobbyDrag.releasePointerCapture?.(e.pointerId); } catch {}
      };
      lobbyDrag.addEventListener('pointerup', stopLobbyDrag);
      lobbyDrag.addEventListener('pointercancel', stopLobbyDrag);
    }

    // Drawer Toggles
    m.querySelectorAll('[data-toggle-drawer]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const target = btn.dataset.toggleDrawer;
        this.activeDrawer = this.activeDrawer === target ? null : target;
        this.renderPage();
      });
    });

    m.querySelectorAll('[data-close-drawer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeDrawer = null;
        this.renderPage();
      });
    });

    // Modal Toggles (Mode Selector)
    m.querySelectorAll('[data-toggle-modal="mode"]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.activeDrawer = this.activeDrawer === 'mode' ? null : 'mode';
        this.renderPage();
      });
    });

    m.querySelectorAll('[data-close-modal]').forEach((el) => {
      el.addEventListener('click', () => {
        this.activeDrawer = null;
        this.renderPage();
      });
    });

    // Party Invitation Code Copy
    const copyPartyBtn = m.querySelector('#btnCopyPartyCode');
    if (copyPartyBtn) {
      copyPartyBtn.addEventListener('click', () => {
        const code = g.multiplayer?.currentPrivateRoom?.code || g.multiplayer?.currentParty?.code || '------';
        g.multiplayer?.copyText(code, copyPartyBtn, 'COPIED ✓');
        this.showRubyToast(0, `CODE ${code} COPIED`);
        g.audio?.ui('click');
      });
    }

    // Party Join via Code Input
    const joinPartyBtn = m.querySelector('#btnJoinPartyCode');
    const joinPartyInput = m.querySelector('#inputPartyCode');
    if (joinPartyBtn && joinPartyInput) {
      const doJoin = () => {
        const code = joinPartyInput.value.trim();
        if (!code) return;
        g.multiplayer?.joinPartyByCode(code);
        g.audio?.ui('click');
      };
      joinPartyBtn.addEventListener('click', doJoin);
      joinPartyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') doJoin();
      });
    }

    // Party Kick
    m.querySelectorAll('[data-party-kick]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const targetId = btn.dataset.partyKick;
        g.multiplayer?.kickPartyMember(targetId);
        g.audio?.ui('click');
      });
    });

    // Party Mode Switcher
    m.querySelectorAll('[data-party-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = btn.dataset.partyMode;
        const mapKey = ['tdm', 'strike', 'strike-squad', 'duel', 'ffa', 'gungame'].includes(mode) ? 'dockyard' : 'ashfall';
        g.selectedMap = mapKey;
        g.multiplayer?.setPartyMode(mode, mapKey);
        this.renderPage();
        g.audio?.ui('click');
      });
    });

    // Party Start or Ready Action
    m.querySelectorAll('[data-party-start-btn]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const party = g.multiplayer?.currentParty;
        const isHost = party?.hostId === g.multiplayer?.id || party?.hostId === 'LOCAL_HOST' || !g.multiplayer?.id;
        if (party && g.multiplayer?.ws?.readyState === WebSocket.OPEN) {
          if (isHost) {
            g.multiplayer.startPartyMatch();
          } else {
            const me = (party.members || []).find((mem) => mem.id === g.multiplayer?.id);
            g.multiplayer.setPartyReady(!me?.ready);
          }
        } else {
          this.action('start');
        }
        g.audio?.ui('click');
      });
    });

    // Party Ready Toggle in Drawer
    const readyToggleBtn = m.querySelector('#btnTogglePartyReady');
    if (readyToggleBtn) {
      readyToggleBtn.addEventListener('click', () => {
        const party = g.multiplayer?.currentParty;
        const me = (party?.members || []).find((mem) => mem.id === g.multiplayer?.id);
        g.multiplayer?.setPartyReady(!me?.ready);
        g.audio?.ui('click');
      });
    }

    // Party Leave Button in Drawer
    const leavePartyBtn = m.querySelector('#btnLeaveParty');
    if (leavePartyBtn) {
      leavePartyBtn.addEventListener('click', () => {
        g.multiplayer?.leaveParty();
        this.activeDrawer = null;
        this.renderPage();
        g.audio?.ui('click');
      });
    }

    // Party Invite Friend in Drawer
    m.querySelectorAll('[data-invite-friend]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const friendName = btn.dataset.inviteFriend;
        g.multiplayer?.inviteFriend(friendName);
        this.showRubyToast(0, `INVITE SENT TO ${friendName}`);
        g.audio?.ui('click');
      });
    });

    // Mode Capacity Selection
    m.querySelectorAll('[data-set-capacity]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cap = parseInt(btn.dataset.setCapacity, 10) || 4;
        if (this.squadState) {
          this.squadState.maxSize = cap;
        }
        g.lobby?.setSquadSize(cap);
        this.renderPage();
      });
    });

    // Map Selection
    m.querySelectorAll('[data-choose-map]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mapKey = btn.dataset.chooseMap;
        if (this.squadState && this.squadState.hostUid !== this.authUser?.uid) return;
        g.selectedMap = mapKey;
        const isBR = isBattleRoyaleMap(mapKey);
        const capacity = isBR ? (this.squadState?.maxSize || 4) : 4;
        g.lobby?.setSquadSize(capacity);
        this.activeDrawer = null;
        this.renderPage();
        g.audio?.ui('click');
      });
    });

    // Mode cards: the whole card is a target, not just the small map button. Clicking the body
    // selects that mode's map (and squad size) and closes the modal; clicks on nested controls
    // (size pills / map buttons) are left to their own handlers.
    m.querySelectorAll('[data-pick-mode]').forEach((card) => {
      const pick = () => {
        if (this.squadState && this.squadState.hostUid !== this.authUser?.uid) return;
        const strike = card.dataset.pickMode === 'strike';
        const mapKey = strike ? 'dockyard' : (isBattleRoyaleMap(g.selectedMap) ? g.selectedMap : 'ashfall');
        g.selectedMap = mapKey;
        g.lobby?.setSquadSize(strike ? 4 : (this.squadState?.maxSize || 4));
        g.multiplayer?.setPartyMode?.(strike ? 'tdm' : 'br', mapKey);
        this.activeDrawer = null;
        this.renderPage();
        g.audio?.ui('click');
      };
      card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        pick();
      });
      card.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        pick();
      });
    });

    // Armory Catalog Tabs
    m.querySelectorAll('[data-armory-tab]').forEach((tab) => {
      tab.addEventListener('click', () => {
        this.armoryTab = tab.dataset.armoryTab;
        this.gsWeapon = this.armoryTab === 'primary' ? s.loadout.primary : s.loadout.secondary;
        this.renderPage();
      });
    });

    // Armory Weapon Selection & Hover
    m.querySelectorAll('[data-gs-weapon]').forEach((card) => {
      card.addEventListener('click', () => {
        const id = card.dataset.gsWeapon;
        this.gsWeapon = id;
        this._showGunPreview(id);
        this.renderPage();
      });
      card.addEventListener('pointerenter', () => {
        const id = card.dataset.gsWeapon;
        this._showGunPreview(id);
      });
    });

    // Armory Equip Button
    m.querySelectorAll('[data-armory-equip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.armoryEquip;
        if (this.armoryTab === 'primary') s.loadout.primary = id;
        else s.loadout.secondary = id;
        saveSettings(s);
        this.persistSettingsToCloud();
        g.audio?.ui('streak');
        g.applyLoadoutChange?.();
        this.renderPage();
      });
    });

    // Armory Attachment Selection
    m.querySelectorAll('[data-gs-att]').forEach((el) => {
      el.addEventListener('click', () => {
        const cur = this.gsWeapon;
        const att = { ...(WEAPONS[cur].defaults || {}), ...(s.loadout.attachments[cur] || {}) };
        const slot = el.dataset.gsAtt, val = el.dataset.gsVal;
        if (val) att[slot] = val; else delete att[slot];
        const store = { ...att };
        for (const sl of SLOTS) if (!(sl in store)) store[sl] = null;
        s.loadout.attachments[cur] = store;
        saveSettings(s);
        this.persistSettingsToCloud();
        g.audio?.ui('click');
        g.applyLoadoutChange?.();
        this._showGunPreview(cur);
        this.renderPage();
      });
    });

    // Mic Toggle Buttons (connects real WebRTC squad mic in addition to lobby visualizer)
    m.querySelectorAll('#btnToggleLobbyMic, #btnToggleLobbyMic2').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (g.multiplayer?.voice) {
          const active = await g.multiplayer.voice();
          if (g.lobby) g.lobby.micActive = !!active;
        } else {
          g.lobby?.toggleMic();
        }
        g.audio?.ui('click');
        this.renderPage();
      });
    });

    // Real UID Copy & Search Friend handlers
    m.querySelector('#btnCopyOwnUid')?.addEventListener('click', (e) => {
      const uid = g.multiplayer?.playerUid || '';
      g.multiplayer?.copyText(uid, e.currentTarget, 'COPIED ✓');
      this.showRubyToast(0, `COPIED UID: ${uid}`);
      g.audio?.ui('click');
    });
    const uidSearchInput = m.querySelector('#uidSearchInput');
    const doUidSearch = () => {
      const q = uidSearchInput?.value?.trim();
      g.multiplayer?.searchByUid(q);
      g.audio?.ui('click');
    };
    m.querySelector('#btnSearchUid')?.addEventListener('click', doUidSearch);
    uidSearchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doUidSearch();
    });
    m.querySelectorAll('[data-send-friend-req]').forEach((btn) => {
      btn.addEventListener('click', () => {
        g.multiplayer?.sendFriendRequest(btn.dataset.sendFriendReq);
        this.showRubyToast(0, 'FRIEND REQUEST SENT');
        g.audio?.ui('click');
      });
    });
    m.querySelectorAll('[data-accept-friend]').forEach((btn) => {
      btn.addEventListener('click', () => {
        g.multiplayer?.acceptFriendRequest(btn.dataset.acceptFriend);
        this.showRubyToast(0, 'FRIEND ADDED');
        g.audio?.ui('click');
      });
    });
    m.querySelectorAll('[data-decline-friend]').forEach((btn) => {
      btn.addEventListener('click', () => {
        g.multiplayer?.declineFriendRequest(btn.dataset.declineFriend);
        g.audio?.ui('click');
      });
    });

    // Private Match (Custom Room) handlers
    m.querySelector('[data-room-create]')?.addEventListener('click', () => {
      const mode = m.querySelector('#roomMode')?.value || 'strike-squad';
      const mapKey = m.querySelector('#roomMap')?.value || (mode.startsWith('br') ? 'ashfall' : 'dockyard');
      const teamSize = Number(m.querySelector('#roomTeamSize')?.value) || 4;
      const maxPlayers = Number(m.querySelector('#roomMaxPlayers')?.value) || 16;
      const speed = Number(m.querySelector('#roomSpeed')?.value) || 1;
      const hp = Number(m.querySelector('#roomHp')?.value) || 200;
      const jump = Number(m.querySelector('#roomJump')?.value) || 1;
      const password = m.querySelector('#roomPassword')?.value || '';
      g.multiplayer?.createPrivateRoom({ mode, mapKey, teamSize, maxPlayers, speed, hp, jump, password });
      this.showRubyToast(0, 'CREATING PRIVATE ROOM…');
      g.audio?.ui('click');
    });
    m.querySelector('[data-share-room]')?.addEventListener('click', (e) => {
      const code = g.multiplayer?.currentPrivateRoom?.code || this.createdRoomCode || '';
      g.multiplayer?.copyText(code, e.currentTarget, 'COPIED ✓');
      this.showRubyToast(0, `PRIVATE ROOM CODE: ${code}`);
    });
    m.querySelector('[data-room-join]')?.addEventListener('click', () => {
      const code = m.querySelector('#roomCode')?.value?.trim();
      const pw = m.querySelector('#roomJoinPassword')?.value || '';
      if (!code) return this.showRubyToast(0, 'ENTER PRIVATE ROOM CODE FIRST');
      g.multiplayer?.joinPrivateRoom(code, pw);
      this.showRubyToast(0, `JOINING ROOM ${code.toUpperCase()}…`);
      g.audio?.ui('click');
    });
    m.querySelector('[data-room-start]')?.addEventListener('click', () => {
      const code = g.multiplayer?.currentPrivateRoom?.code || this.createdRoomCode;
      if (code) g.multiplayer?.startPrivateRoom(code);
      g.audio?.ui('click');
    });

    // Dedicated Private Room Waiting View ('private-room') handlers
    if (this.page === 'private-room') {
      const getCode = () => g.multiplayer?.currentPrivateRoom?.code || this.createdRoomCode || '';
      m.querySelector('#btnPrCopyCode')?.addEventListener('click', (e) => {
        const code = getCode();
        g.multiplayer?.copyText(code, e.currentTarget, 'COPIED ✓');
        this.showRubyToast(0, code ? `COPIED CODE: ${code}` : 'CONNECTING FOR CODE…');
        g.audio?.ui('click');
      });
      const copyShareLink = (e) => {
        const code = getCode();
        const shareUrl = `${location.origin}${location.pathname}?room=${encodeURIComponent(code)}`;
        g.multiplayer?.copyText(shareUrl, e?.currentTarget, 'LINK COPIED ✓');
        this.showRubyToast(0, `INVITE LINK COPIED (${code})`);
        g.audio?.ui('click');
      };
      m.querySelector('#btnPrCopyLink')?.addEventListener('click', copyShareLink);
      m.querySelectorAll('[id^="btnPrCopySlot_"]').forEach((el) => el.addEventListener('click', copyShareLink));

      const joinCodeEl = m.querySelector('#prJoinInput');
      const doPrJoin = () => {
        const code = joinCodeEl?.value?.trim();
        if (!code) return this.showRubyToast(0, 'PASTE NUMERIC ROOM CODE FIRST');
        g.multiplayer?.joinPrivateRoom(code);
        g.audio?.ui('click');
      };
      m.querySelector('#btnPrJoin')?.addEventListener('click', doPrJoin);
      joinCodeEl?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doPrJoin(); });

      m.querySelectorAll('[data-pr-mode]').forEach((btn) => btn.addEventListener('click', () => {
        const mode = btn.dataset.prMode;
        const mapKey = ['tdm', 'strike-squad', 'duel', 'ffa', 'gungame'].includes(mode) ? 'dockyard' : (isBattleRoyaleMap(g.selectedMap) ? g.selectedMap : 'ashfall');
        if (g.multiplayer) {
          g.multiplayer.selectedMode = mode;
          if (g.multiplayer.currentPrivateRoom) {
            g.multiplayer.currentPrivateRoom.mode = mode;
            g.multiplayer.currentPrivateRoom.mapKey = mapKey;
          }
        }
        g.selectedMap = mapKey;
        this.renderPage();
        g.audio?.ui('click');
      }));

      const chatInput = m.querySelector('#prRoomChatInput');
      const doChat = () => {
        const txt = chatInput?.value?.trim();
        if (!txt) return;
        g.multiplayer?.sendRoomChat(txt);
        chatInput.value = '';
        g.audio?.ui('click');
      };
      m.querySelector('#btnPrRoomChatSend')?.addEventListener('click', doChat);
      chatInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doChat(); });

      m.querySelector('#btnPrCreateFresh')?.addEventListener('click', () => {
        g.multiplayer?.createPrivateRoom({ mode: g.multiplayer?.selectedMode || 'br', mapKey: g.selectedMap || 'ashfall' });
        g.audio?.ui('click');
      });

      m.querySelector('#btnPrStartMatch')?.addEventListener('click', () => {
        const code = getCode();
        const mode = g.multiplayer?.selectedMode || 'br';
        const mapKey = ['tdm', 'strike-squad', 'duel', 'ffa', 'gungame'].includes(mode) ? 'dockyard' : (g.selectedMap || 'ashfall');
        if (code) g.multiplayer?.send({ type: 'private-start', code, mode, mapKey });
        g.audio?.ui('click');
      });
    }



    m.querySelectorAll('[data-equip-skin]').forEach((button) => button.addEventListener('click', () => {
      if (!this.progression.equipSkin(button.dataset.equipSkin)) return;
      g.applyLoadoutChange?.();
      this.eventNotice = `${EVENT_SKINS[button.dataset.equipSkin]?.name || 'FIELD SKIN'} EQUIPPED`;
      g.audio?.ui('click');
      this.renderPage();
    }));

    m.querySelectorAll('[data-equip-outfit]').forEach((button) => button.addEventListener('click', () => {
      if (!this.progression.equipOutfit(button.dataset.equipOutfit)) return;
      g.lobby?.setOutfit(this.progression.data.equippedOutfit);
      this.eventNotice = `${EVENT_OUTFITS[button.dataset.equipOutfit]?.name || 'OPERATOR KIT'} EQUIPPED`;
      g.audio?.ui('click');
      this.renderPage();
    }));

    // Settings Inputs
    m.querySelectorAll('input[data-set]').forEach((el) => {
      const key = el.dataset.set;
      el.addEventListener('input', () => {
        let v = el.type === 'checkbox' ? el.checked : el.type === 'range' ? parseFloat(el.value) : el.value;
        s[key] = v;
        if (key === 'botCount') s.botCountAuto = false;
        if (el.type === 'range') {
          const lo = parseFloat(el.min), hi = parseFloat(el.max);
          const pct = hi > lo ? ((v - lo) / (hi - lo)) * 100 : 0;
          el.style.setProperty('--p', `${Math.max(0, Math.min(100, pct))}%`);
        }
        const lbl = m.querySelector(`[data-val="${key}"]`);
        if (lbl) lbl.textContent = key === 'volume' ? Math.round(v * 100) : key === 'renderScale' || key === 'sharpness' ? Math.round(v * 100) + '%' : v;
        if (key === 'volume') g.audio.setVolume(v);
        if (key === 'adaptiveQuality' && !v) s.adaptiveLevel = 0;
        if (key === 'cursorSize') g.virtualCursor?._applySize();
        if (['renderScale', 'sharpness', 'dynamicRes', 'adaptiveQuality'].includes(key)) { g.renderer.applySettings(); const elRes = m.querySelector('[data-resinfo]'); if (elRes) elRes.textContent = this.resInfo(); }
        if (key.startsWith('fx')) g.effects?.applySettings();
        if (el.type === 'checkbox') g.audio.ui('click');
        saveSettings(s);
        this.persistSettingsToCloud();
      });
    });

    m.querySelectorAll('[data-seg]').forEach((el) => el.addEventListener('click', () => {
      const key = el.dataset.seg;
      if (key === 'platformMode') {
        const mode = el.dataset.v;
        if (mode === 'auto') {
          localStorage.removeItem('atomicfrontline.deviceChoice');
          localStorage.removeItem('atomicfrontline.rememberDevice');
        } else {
          localStorage.setItem('atomicfrontline.deviceChoice', mode);
        }
        const autoDev = detectDevice();
        const isMob = mode === 'mobile' || (mode === 'auto' && autoDev.mobile);
        const isPh = mode === 'mobile' || (mode === 'auto' && autoDev.phone);
        document.documentElement.classList.toggle('is-mobile', isMob);
        document.documentElement.classList.toggle('is-phone', isPh);
        g.renderer?.setDeviceProfile?.();
        g.touchControls?.refreshDeviceProfile?.();
        el.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
        m.querySelectorAll('[data-seg="upscaling"]').forEach((b) => b.classList.toggle('on', b.dataset.v === s.upscaling));
        m.querySelectorAll('[data-seg="quality"]').forEach((b) => b.classList.toggle('on', String(b.dataset.v) === String(s.quality)));
        const elRes = m.querySelector('[data-resinfo]'); if (elRes) elRes.textContent = this.resInfo();
        g.audio.ui('click');
        saveSettings(s);
        return;
      }
      s[key] = (key === 'quality' || key === 'fxQuality') ? parseInt(el.dataset.v, 10) : el.dataset.v;
      if (key === 'quality') {
        s.qualityAuto = false; s.adaptiveLevel = 0;
        if (s.upscalingAuto !== false) s.upscaling = ['performance', 'balanced', 'quality', 'off'][s.quality];
      }
      if (key === 'upscaling') s.upscalingAuto = false;
      if (key === 'fxQuality') s.fxQualityAuto = false;
      if (key === 'cursorMode') {
        g.input.setCursorMode(s.cursorMode);
        g.input.dismissCursor();
      }
      el.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
      if (key === 'quality' || key === 'upscaling') {
        g.renderer.applySettings();
        m.querySelectorAll('[data-seg="upscaling"]').forEach((b) => b.classList.toggle('on', b.dataset.v === s.upscaling));
        const elRes = m.querySelector('[data-resinfo]'); if (elRes) elRes.textContent = this.resInfo();
      }
      if (key === 'fxQuality') g.effects?.applySettings();
      g.audio.ui('click');
      saveSettings(s);
      this.persistSettingsToCloud();
    }));

    m.querySelector('[data-bench]')?.addEventListener('click', () => { g.audio.ui('click'); runBenchmark(g); });

    m.querySelectorAll('[data-cursor-key]').forEach((el) => el.addEventListener('click', () => {
      s.cursorKey = el.dataset.cursorKey;
      g.input.setCursorKey(s.cursorKey);
      el.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
      g.audio.ui('click');
      saveSettings(s);
      this.persistSettingsToCloud();
    }));

    // The "Customize HUD" shortcut in the Settings page is handled by the delegated [data-act] listener.

    m.querySelectorAll('[data-color]').forEach((el) => el.addEventListener('click', () => {
      s.crosshairColor = el.dataset.color;
      el.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === el));
      g.audio.ui('click'); saveSettings(s); this.persistSettingsToCloud();
    }));

    // Auth Provider Sign-in
    m.querySelectorAll('[data-provider]').forEach((button) => button.addEventListener('click', async () => {
      const provider = button.dataset.provider;
      if (this.authBusy) return;
      this.authBusy = true;
      this.authMessage = 'AUTHENTICATING // CONTACTING SECURE GATEWAY…';
      this.renderPage();
      try {
        const user = await startProviderSignIn(provider);
        if (user) {
          await this.handleAuthenticatedUser(user);
        }
      } catch (error) {
        console.warn('Provider sign-in error:', error);
        this.authState = 'error';
        this.authMessage = firebaseCredentialError(error);
        this.renderPage();
      } finally {
        this.authBusy = false;
      }
    }));

    // Guest Login
    m.querySelector('[data-guest-login]')?.addEventListener('click', () => {
      const input = m.querySelector('#guestCallsignInput');
      const val = input?.value?.trim() || 'GUEST_OPERATOR';
      this.activateGuest(val);
    });

    m.querySelectorAll('[data-signout]').forEach((b) => b.addEventListener('click', async () => {
      await endSession();
      localStorage.removeItem('atomicfrontline.guestMode');
      this.authUser = null;
      this.operatorProfile = null;
      if (!isNativeGameShell()) {
        window.location.replace('/?auth=required&next=/play.html');
        return;
      }
      this.page = 'login';
      this.renderPage();
    }));

    if (this.page === 'create-profile') {
      const form = m.querySelector('[data-player-form]');
      const nickInput = m.querySelector('#playerNickname');
      const status = m.querySelector('[data-nick-status]');
      const previewName = m.querySelector('[data-preview-name]');
      const previewAvatar = m.querySelector('[data-preview-avatar]');
      // Avatar picker: keep the preview glyph and the selection in sync.
      m.querySelectorAll('input[name="avatar"]').forEach((radio) => radio.addEventListener('change', () => {
        this.selectedAvatar = radio.value;
        if (previewAvatar) previewAvatar.textContent = AVATARS.find((a) => a.id === radio.value)?.symbol || 'AF';
      }));
      // Live callsign feedback — the status line always promised availability checking "as you type",
      // but nothing was ever bound to the input.
      nickInput?.addEventListener('input', () => {
        const value = nickInput.value.trim();
        if (previewName) previewName.textContent = value ? value.toUpperCase() : 'YOUR CALLSIGN';
        if (!status) return;
        if (!/^[A-Za-z0-9_]{3,16}$/.test(value)) {
          status.textContent = '3-16 CHARACTERS — LETTERS, NUMBERS, UNDERSCORE';
          return;
        }
        checkNicknameAvailable(value)
          .then((ok) => { status.textContent = ok ? `${value.toUpperCase()} IS AVAILABLE` : `${value.toUpperCase()} IS TAKEN`; })
          .catch(() => { status.textContent = 'AVAILABILITY CHECK UNAVAILABLE — YOU CAN STILL CONFIRM'; });
      });
      // The form had NO submit handler at all: CONFIRM OPERATOR (or Enter in the callsign field)
      // natively submitted and RELOADED the whole game, losing every bit of state. Route the submit
      // through the same profile creation + activation path the Google sign-in flow uses.
      form?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const message = m.querySelector('[data-auth-message]');
        const setMsg = (text) => { this.authMessage = text; if (message) message.textContent = text; };
        if (!this.authUser) {
          setMsg('SIGN IN WITH A PROVIDER FIRST — PROFILES BELONG TO AN ACCOUNT.');
          return;
        }
        try {
          const profile = await createPlayerProfile(this.authUser, nickInput?.value.trim(), this.selectedAvatar, this.s);
          try {
            localStorage.setItem('atomicfrontline.profile.' + this.authUser.uid, JSON.stringify(profile));
            localStorage.setItem('atomicfrontline.callsign', profile.nickname || profile.name);
          } catch { /* private mode — the session still works from memory */ }
          await this._activateProfile(profile, this.authUser);
        } catch (error) {
          setMsg(String(error?.message || error).toUpperCase());
        }
      });
    }
  }

  // ---------------------------------------------------------------- 3D Armory Weapon Preview
  _stopGunPreview() {
    cancelAnimationFrame(this._gunPreviewFrame);
    this._gunPreview?.dispose();
    this._gunPreview = null;
    this._gunPreviewScene = null;
    this._gunPreviewModel = null;
  }

  _mountGunPreview(id) {
    this._stopGunPreview();
    const canvas = this.main.querySelector('[data-gun-preview]');
    if (!canvas) return;
    const parent = canvas.parentElement;
    const w = parent?.clientWidth || 400;
    const h = parent?.clientHeight || 260;

    const R = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
    R.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    R.setSize(w, h, false);
    R.outputColorSpace = THREE.SRGBColorSpace;
    this._gunPreview = R;

    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x22262c, 2.2));
    const key = new THREE.DirectionalLight(0xffdfac, 3.8); key.position.set(2, 4, 3); scene.add(key);
    const rim = new THREE.DirectionalLight(0x7da9c5, 1.8); rim.position.set(-3, 2, -3); scene.add(rim);
    this._gunPreviewScene = scene;

    const camera = new THREE.PerspectiveCamera(32, w / h, 0.01, 100);
    camera.position.set(0, 0.15, 3.2);
    this._gunPreviewCamera = camera;

    this._showGunPreview(id);

    // Interactive Drag to Rotate (360 degrees)
    let isDragging = false;
    let prevX = 0;
    let prevY = 0;
    const canvasFrame = parent || canvas;
    canvasFrame.addEventListener('pointerdown', (e) => {
      isDragging = true;
      prevX = e.clientX;
      prevY = e.clientY;
      canvasFrame.setPointerCapture?.(e.pointerId);
    });
    canvasFrame.addEventListener('pointermove', (e) => {
      if (!isDragging || !this._gunPreviewModel) return;
      const dx = e.clientX - prevX;
      const dy = e.clientY - prevY;
      prevX = e.clientX;
      prevY = e.clientY;
      this._gunPreviewModel.rotation.y += dx * 0.015;
      this._gunPreviewModel.rotation.x = Math.max(-0.6, Math.min(0.6, this._gunPreviewModel.rotation.x + dy * 0.01));
    });
    const stopDrag = (e) => {
      if (!isDragging) return;
      isDragging = false;
      try { canvasFrame.releasePointerCapture?.(e.pointerId); } catch {}
    };
    canvasFrame.addEventListener('pointerup', stopDrag);
    canvasFrame.addEventListener('pointercancel', stopDrag);

    let lastRender = 0;
    const frame = (now) => {
      if (!this._gunPreview) return;
      this._gunPreviewFrame = requestAnimationFrame(frame);
      if (now - lastRender < 1000 / 30) return;
      lastRender = now;
      if (!isDragging && this._gunPreviewModel) {
        this._gunPreviewModel.rotation.y += 0.008;
      }
      R.render(scene, camera);
    };
    frame(0);
  }

  _showGunPreview(id) {
    if (!this._gunPreviewScene) return;
    this._previewRequested = id;
    const def = WEAPONS[id];
    const src = this.game.gunModels?.src?.[def?.model];
    if (!src) {
      this.game.gunModels?.ensure?.([def?.model].filter(Boolean)).then(() => {
        if (this._previewRequested === id && this.game.gunModels?.src?.[def?.model]) {
          this._showGunPreview(id);
        }
      });
      return;
    }
    if (this._gunPreviewModel) this._gunPreviewScene.remove(this._gunPreviewModel);

    const model = src.clone(true);
    const skin = this.progression.equippedSkinFor(id);
    if (skin) applyWeaponSkin(model, skin);

    // Apply attachments
    const att = { ...(def.defaults || {}), ...(this.s.loadout.attachments[id] || {}) };
    const bb = new THREE.Box3().setFromObject(model);
    const size = bb.getSize(new THREE.Vector3());
    const center = bb.getCenter(new THREE.Vector3());

    let muzzle = model.getObjectByName('MuzzleDeviceTip') || model.getObjectByName('MuzzleSocket');
    if (!muzzle) {
      muzzle = new THREE.Object3D();
      muzzle.position.set(0, center.y, bb.min.z);
      model.add(muzzle);
    }

    const sidearm = def.cls === 'Handgun';
    if (att.muzzle === 'suppressor') {
      const sup = GunModels.suppressor(sidearm ? 0.18 : 0.28, sidearm ? 0.024 : 0.032);
      sup.position.copy(muzzle.position);
      model.add(sup);
    } else if (att.muzzle && att.muzzle !== 'none') {
      const md = GunModels.muzzleDevice(att.muzzle, sidearm ? 0.016 : 0.02);
      md.position.copy(muzzle.position);
      model.add(md);
    }

    if (att.underbarrel === 'vgrip') {
      const vg = GunModels.vgrip();
      vg.position.set(0, bb.min.y + 0.02, center.z);
      model.add(vg);
    } else if (att.underbarrel === 'agrip') {
      const ag = GunModels.agrip();
      ag.position.set(0, bb.min.y + 0.02, center.z);
      model.add(ag);
    } else if (att.underbarrel === 'bipod') {
      const bp = GunModels.bipod();
      bp.position.set(0, bb.min.y + 0.01, center.z - 0.1);
      model.add(bp);
    }

    if (att.laser) {
      const lz = GunModels.laser();
      lz.position.set(bb.max.x + 0.01, center.y, center.z);
      model.add(lz);
    }

    const finalBox = new THREE.Box3().setFromObject(model);
    const finalSize = finalBox.getSize(new THREE.Vector3());
    const finalCenter = finalBox.getCenter(new THREE.Vector3());
    model.position.sub(finalCenter);
    model.scale.multiplyScalar(2.2 / Math.max(finalSize.x, finalSize.y, finalSize.z));
    model.rotation.x = 0.12;
    model.rotation.y = Math.PI * 0.15;
    model.rotation.z = -0.05;

    this._gunPreviewScene.add(model);
    this._gunPreviewModel = model;
  }

  // ---------------------------------------------------------------- Elite Pass
  passHtml() {
    const info = this.progression.passInfo();
    const rewardLabel = (reward) => reward.type === 'ruby' ? `+${formatCurrency(reward.amount)} RUBY`
      : reward.type === 'tokens' ? `+${reward.amount} TOKEN${reward.amount === 1 ? '' : 'S'}`
        : reward.type === 'skin' ? (EVENT_SKINS[reward.id]?.name || 'WEAPON FINISH').toUpperCase()
          : reward.type === 'outfit' ? (EVENT_OUTFITS[reward.id]?.name || 'OUTFIT').toUpperCase()
            : (EVENT_COSMETICS[reward.id]?.name || 'COSMETIC').toUpperCase();

    const tierCards = [];
    for (let tier = 1; tier <= PASS_TIERS; tier++) {
      const reached = tier <= info.tier;
      const entry = PASS_REWARDS[tier - 1];
      const cell = (track) => {
        const reward = entry[track];
        const claimed = info.claimed.includes(`${tier}:${track}`);
        const needsPremium = track === 'premium' && !info.premium;
        const claimable = reached && !claimed && !needsPremium;
        const state = claimed ? 'claimed' : claimable ? 'claimable' : needsPremium && reached ? 'premium-locked' : 'locked';
        return `<button type="button" class="pass-cell ${track} ${state}"${claimable ? ` data-pass-claim="${tier}:${track}"` : ''}${!claimable ? ' disabled' : ''}>
            <small>${track === 'premium' ? 'PREMIUM' : 'FREE'}</small>
            <b>${rewardLabel(reward)}</b>
            <span class="pass-cell-state">${claimed ? 'CLAIMED' : claimable ? 'CLAIM' : needsPremium && reached ? 'PREMIUM' : '&#128274;'}</span>
          </button>`;
      };
      tierCards.push(`<div class="pass-tier${reached ? ' reached' : ''}">
          <span class="pass-tier-num">${tier}</span>
          ${cell('free')}
          ${cell('premium')}
        </div>`);
    }

    const xpPct = Math.min(100, Math.round((info.xp / info.need) * 100));
    return `<div class="operations-page pass-page">
      <header class="pass-hero">
        <div class="pass-hero-title">
          <span class="pass-kicker">SEASON ${info.seasonNumber} · ${esc(info.seasonName)}</span>
          <h2>ELITE PASS</h2>
          <div class="pass-season-timer"><small>SEASON ENDS IN</small> <span data-event-countdown="${info.seasonEndsAt}">—</span></div>
        </div>
        <div class="pass-progress">
          <div class="pass-progress-head">
            <strong>TIER ${info.tier} <i>/ ${info.tiers}</i></strong>
            <span>${info.xp} / ${info.need} PASS XP TO TIER ${Math.min(info.tiers, info.tier + 1)}</span>
          </div>
          <div class="pass-progress-track"><i style="width: ${xpPct}%"></i></div>
        </div>
        <div class="pass-premium">
          ${info.premium
            ? '<span class="pass-premium-active">PREMIUM ACTIVE</span>'
            : `<button type="button" class="pass-premium-buy" data-pass-buy>
                <small>UNLOCK ALL PREMIUM REWARDS</small>
                <strong>UPGRADE · ${formatCurrency(info.premiumCost)} ${ICONS.diamond}</strong>
              </button>`}
          <span class="pass-wallet">${formatCurrency(this.progression.data.ruby)} RUBY</span>
        </div>
      </header>

      <div class="pass-track">${tierCards.join('')}</div>

      <div class="pass-earn">
        <h3><i></i>EARN PASS XP</h3>
        <div class="pass-earn-grid">
          <div><strong>+10 XP</strong><span>Complete any match</span></div>
          <div><strong>+10 XP</strong><span>Win a match</span></div>
          <div><strong>+2 XP</strong><span>Per elimination (max 20 per match)</span></div>
        </div>
        <p>Rewards convert to Ruby automatically when you already own the cosmetic. The track resets when the season ends.</p>
      </div>
    </div>`;
  }

  /**
   * Credit the reward of a finished match.
   *
   * This is called the moment the match ends, not from the 2.5 s timer that waits for the death
   * animation. Crediting it from the timer meant that reloading the page inside that window lost
   * the reward entirely, and that a new match started inside the window was credited with the
   * previous match's result.
   */
  creditMatchReward(payload = {}) {
    const victory = payload.won === 'VICTORY' || payload.won === true || payload.placement === 1;
    const kills = payload.kills || 0;
    const score = payload.score || kills * 100;
    const gained = this.progression.recordMatch({ kills, score, won: victory });
    return { ...gained, kills, score, victory };
  }

  showEnd(result, credited = null) {
    // Match.end passes a structured result. Accept old string callers during hot reloads too.
    const payload = typeof result === 'string' ? { won: result } : (result || {});
    const victory = payload.won === 'VICTORY' || payload.won === true || payload.placement === 1;
    const kills = payload.kills || 0;
    const score = payload.score || kills * 100;
    // The reward is normally credited by creditMatchReward() the moment the match ended; fall
    // back to crediting it here for callers that do not have a pre-computed reward.
    const gained = credited || this.creditMatchReward(payload);

    // A match can only end once, but guard against a stale card surviving a fast restart/reload.
    document.querySelectorAll('.match-end-overlay').forEach((node) => node.remove());
    clearTimeout(this._autoLobbyTimer);
    const autoLobby = !!payload.autoLobby;
    const endCard = h(`<div class="match-end-overlay ${victory ? 'victory' : 'defeat'}">
      <div class="match-end-card">
        <div class="match-end-head">
          <span class="match-end-tag">${victory ? 'TACTICAL VICTORY' : 'ELIMINATED'}</span>
          <h1>${victory ? 'CHAMPIONS // SQUAD SURVIVED' : autoLobby ? 'NO RESPAWNS REMAINING' : 'MATCH CONCLUDED'}</h1>
        </div>
        <div class="match-end-stats">
          <div class="stat-box"><small>KILLS</small><strong>${kills}</strong></div>
          <div class="stat-box"><small>SCORE</small><strong>${formatCurrency(score)}</strong></div>
          <div class="stat-box"><small>RUBY EARNED</small><strong>+${gained.ruby}</strong></div>
        </div>
        <div class="match-end-actions">
          <button type="button" class="match-end-btn primary" data-act="home">${autoLobby ? 'RETURNING TO LOBBY…' : 'RETURN TO LOBBY'}</button>
        </div>
      </div>
    </div>`);

    document.body.appendChild(endCard);
    const returnHome = () => {
      clearTimeout(this._autoLobbyTimer);
      endCard.remove();
      this.game.match.state = 'idle';
      this.game.multiplayer?.leaveMatchRoom?.();
      this.open(false, 'home');
    };
    endCard.querySelector('[data-act="home"]')?.addEventListener('click', returnHome);
    if (autoLobby) {
      this._autoLobbyTimer = setTimeout(returnHome, 1600);
    }
  }
}
