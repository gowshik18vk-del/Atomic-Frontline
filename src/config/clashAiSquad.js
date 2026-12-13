/**
 * Clash Squad AI Teammate Configuration.
 *
 * Defines the four individually addressable AI teammates for Clash Squad mode,
 * their configurable names, internal IDs, phonetic speech-recognition aliases,
 * and individual Gemini TTS voice assignments.
 *
 * No artificial character classes or fixed personality stereotypes are assigned.
 * Names and voices can be updated here or overridden via runtime config.
 */

export const CLASH_AI_STORAGE_KEY = 'atomicfrontline.clashAiConfig';

export const GEMINI_VOICE_CATALOG = Object.freeze([
  { id: 'Zephyr', label: 'Bright / Clear' },
  { id: 'Puck', label: 'Upbeat / Crisp' },
  { id: 'Charon', label: 'Steady / Informative' },
  { id: 'Fenrir', label: 'Grounded / Direct' },
  { id: 'Kore', label: 'Firm / Focused' },
  { id: 'Aoede', label: 'Natural / Easy' },
  { id: 'Orus', label: 'Resonant / Calm' },
  { id: 'Leda', label: 'Youthful / Alert' },
]);

export const DEFAULT_CLASH_TEAMMATES = Object.freeze([
  {
    id: 'arin',
    name: 'Arin',
    aliases: ['arin', 'aaron', 'erin', 'aren', 'aron', 'arun', 'aryan', 'orin', 'airan', 'arin\'s', 'aaron\'s'],
    voiceName: 'Zephyr',
  },
  {
    id: 'kiro',
    name: 'Kiro',
    aliases: ['kiro', 'kero', 'hero', 'hiro', 'kyro', 'keero', 'kiroh', 'cairo', 'kylo', 'kiro\'s', 'kiros', 'hero\'s'],
    voiceName: 'Puck',
  },
  {
    id: 'niko',
    name: 'Niko',
    aliases: ['niko', 'nico', 'neko', 'neeko', 'nikko', 'nicko', 'nicolas', 'niko\'s', 'nico\'s'],
    voiceName: 'Charon',
  },
  {
    id: 'rian',
    name: 'Rian',
    aliases: ['rian', 'rin', 'ren', 'ryan', 'rayan', 'rhian', 'rain', 'reon', 'rien', 'reyn', 'ryann', 'ian', 'rian\'s', 'ryan\'s', 'rin\'s'],
    voiceName: 'Fenrir',
  },
]);

export const SQUAD_ADDRESS_PHRASES = Object.freeze([
  'everyone',
  'everybody',
  'all of you',
  'whole squad',
  'full squad',
  'my squad',
  'our squad',
  'the squad',
  'squad',
  'team',
  'teammates',
  'you guys',
  'guys',
  'yall',
  "y'all",
  'all teammates',
  'anybody',
  'anyone',
  'somebody',
  'someone',
  'boys',
  'crew',
  'all four',
]);

export const CLASH_VOICE_DEFAULTS = Object.freeze({
  defaultVolume: 0.9,
  micThreshold: 0.015,
  silenceHoldMs: 320,
  minSpeechMs: 180,
  maxSpeechMs: 9000,
  preRollMs: 180,
  followUpWindowMs: 45_000,
  maxHistoryTurnsPerTeammate: 8,
  maxSquadResponders: 2,
});

const RESERVED_TEAMMATE_NAMES = new Set(['atomic']);
const VALID_VOICES = new Set(GEMINI_VOICE_CATALOG.map((v) => v.id));

/**
 * Sanitize and validate a configurable 4-teammate roster.
 * Falls back per slot to DEFAULT_CLASH_TEAMMATES if an override is invalid or collides.
 */
export function normalizeClashTeammates(overrides = null) {
  const list = Array.isArray(overrides) ? overrides : [];
  const usedIds = new Set();
  const usedNames = new Set();
  const result = [];

  for (let i = 0; i < 4; i++) {
    const base = DEFAULT_CLASH_TEAMMATES[i];
    const custom = list[i] && typeof list[i] === 'object' ? list[i] : {};

    let rawName = String(custom.name ?? base.name).trim().replace(/\s+/g, ' ').slice(0, 20);
    if (!rawName || RESERVED_TEAMMATE_NAMES.has(rawName.toLowerCase()) || usedNames.has(rawName.toLowerCase())) {
      rawName = base.name;
    }

    let rawId = String(custom.id ?? rawName.toLowerCase().replace(/[^a-z0-9_-]/g, '') ?? base.id)
      .trim()
      .toLowerCase()
      .slice(0, 20);
    if (!rawId || RESERVED_TEAMMATE_NAMES.has(rawId) || usedIds.has(rawId)) {
      rawId = base.id;
    }

    const voiceName = VALID_VOICES.has(custom.voiceName) ? custom.voiceName : base.voiceName;
    const customAliases = Array.isArray(custom.aliases)
      ? custom.aliases.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const baseAliases = rawName.toLowerCase() === base.name.toLowerCase() ? base.aliases : [];
    const aliasSet = new Set([rawName.toLowerCase(), rawId, ...baseAliases, ...customAliases]);

    usedIds.add(rawId);
    usedNames.add(rawName.toLowerCase());
    result.push({
      id: rawId,
      name: rawName,
      aliases: [...aliasSet],
      voiceName,
    });
  }

  return result;
}

/**
 * Load Clash Squad AI teammate configuration (with optional browser localStorage overrides).
 */
export function loadClashAiConfig() {
  let stored = null;
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(CLASH_AI_STORAGE_KEY);
      if (raw) stored = JSON.parse(raw);
    } catch {
      stored = null;
    }
  }
  const teammates = normalizeClashTeammates(stored?.teammates);
  const voiceVolume = Number.isFinite(Number(stored?.voiceVolume))
    ? Math.max(0, Math.min(1, Number(stored.voiceVolume)))
    : CLASH_VOICE_DEFAULTS.defaultVolume;

  return {
    teammates,
    voiceVolume,
  };
}

/**
 * Persist Clash Squad AI teammate configuration overrides in browser localStorage.
 */
export function saveClashAiConfig(config) {
  if (typeof localStorage === 'undefined' || !config) return;
  try {
    const payload = {
      teammates: normalizeClashTeammates(config.teammates),
      voiceVolume: Number.isFinite(Number(config.voiceVolume))
        ? Math.max(0, Math.min(1, Number(config.voiceVolume)))
        : CLASH_VOICE_DEFAULTS.defaultVolume,
    };
    localStorage.setItem(CLASH_AI_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}
