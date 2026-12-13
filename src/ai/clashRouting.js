/**
 * Deterministic + Phonetic Name-Based Teammate Routing for Clash Squad.
 *
 * Ensures:
 *  - Single-teammate address routes exclusively to that teammate (no duplicate replies).
 *  - Common speech-recognition errors and pronunciation variations map cleanly.
 *  - Squad-wide address selects up to 2–3 teammates (never all 4 simultaneously).
 *  - Unaddressed follow-ups use recent conversation context, or request brief clarification when uncertain.
 */

import { CLASH_VOICE_DEFAULTS, SQUAD_ADDRESS_PHRASES } from '../config/clashAiSquad.js';

const FOLLOW_UP_SIGNALS = [
  'yes', 'yeah', 'yep', 'no', 'nope', 'okay', 'ok', 'copy', 'roger', 'thanks', 'thank you',
  'got it', 'go ahead', 'stay here', 'follow me', 'come to me', 'come here', 'cover me',
  'watch out', 'push', 'fall back', 'behind you', 'right there', 'on me', 'what about',
  'how about', 'why', 'where', 'when', 'how much', 'how many', 'are you sure', 'really',
  'same', 'do that', 'help', 'revive', 'hold here', 'rush',
];

export const VALID_NPC_ACTIONS = new Set(['follow', 'hold', 'push', 'cover', 'free']);

const COMMAND_RULES = [
  {
    action: 'free',
    re: /\b(free to engage|do your thing|patrol|roam|spread out|split up|at ease|cancel order|never\s*mind|move freely|release)\b/i,
  },
  {
    action: 'follow',
    re: /\b(come\s+(?:right\s+|over\s+)?(?:to\s+me|here|with\s+me)|get\s+(?:over\s+here|to\s+me)|move\s+to\s+me|run\s+to\s+me|follow\s+me|stick\s+with\s+me|stay\s+with\s+me|stay\s+(?:by|beside|close\s+to)\s+me|on\s+me|back\s+me\s+up|cover\s+me|with\s+me|rally(?:\s+on\s+me)?|regroup(?:\s+on\s+me)?|need\s+you\s+(?:here|with\s+me|on\s+me))\b/i,
  },
  {
    action: 'cover',
    re: /\b(take\s+cover|get\s+(?:in\s+cover|to\s+cover|down)|fall\s+back|retreat|pull\s+back|get\s+back|back\s+off)\b/i,
  },
  {
    action: 'hold',
    re: /\b(hold(?:\s+(?:here|there|this|that|position|your\s+ground|angle|site|still))?|stay\s+(?:here|there|put|down)|wait\s+(?:here|there)|stop(?:\s+moving)?|freeze|guard\s+(?:here|this|that)|defend\s+(?:here|this))\b/i,
  },
  {
    action: 'push',
    re: /\b(push(?:\s+(?:up|forward|mid|them|in|now))?|attack|rush|advance|charge|move\s+(?:up|forward|in)|go\s+(?:forward|get\s+them|after\s+them)|hunt|flank)\b/i,
  },
];

/**
 * Extract structured NPC squad orders from a player utterance and resolved routing.
 * Returns e.g. [{ targetId: 'kiro', action: 'follow' }].
 */
export function extractNpcCommands(transcript, routing, teammates = [], llmCommand = 'none') {
  const norm = normalizeSpeechText(transcript);
  let action = null;

  for (const rule of COMMAND_RULES) {
    if (rule.re.test(norm)) {
      action = rule.action;
      break;
    }
  }

  const normalizedLlmCmd = String(llmCommand || '').toLowerCase().trim();
  if (!action && VALID_NPC_ACTIONS.has(normalizedLlmCmd)) {
    action = normalizedLlmCmd;
  }

  if (!action) return [];

  let orderTargetIds = Array.isArray(routing?.targetIds) ? [...routing.targetIds] : [];
  // For squad-wide commands ("Everyone, come to me"), move all teammates even if only 2 speak.
  if (routing?.mode === 'squad' && Array.isArray(teammates) && teammates.length) {
    orderTargetIds = teammates.map((t) => t.id);
  }
  if (!orderTargetIds.length) return [];

  const unique = [...new Set(orderTargetIds)];
  return unique.map((targetId) => ({ targetId, action }));
}

export function normalizeSpeechText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/[^a-z0-9'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Lightweight phonetic signature tolerant of common STT substitutions
 * (e.g. "kero"/"kiro", "aaron"/"arin", "nico"/"niko", "ryan"/"rian").
 */
export function phoneticKey(word) {
  let w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return '';
  w = w
    .replace(/^kn/, 'n')
    .replace(/^wr/, 'r')
    .replace(/^wh/, 'w')
    .replace(/ph/g, 'f')
    .replace(/qu/g, 'k')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/[ckq]+/g, 'k')
    .replace(/y/g, 'i')
    .replace(/([a-z])\1+/g, '$1');
  const head = w[0];
  const tail = w.slice(1).replace(/[aeiou]/g, '');
  return head + tail;
}

export function editDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;

  const prev = new Array(t.length + 1);
  const curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;

  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
  }
  return prev[t.length];
}

function findTeammateMentions(normalizedText, teammates) {
  if (!normalizedText || !Array.isArray(teammates)) return [];
  const tokens = normalizedText.split(/\s+/).filter(Boolean);
  const mentions = [];
  const seenIds = new Set();

  for (let idx = 0; idx < tokens.length; idx++) {
    const rawTok = tokens[idx];
    const tok = rawTok.replace(/'s$/, '');
    if (!tok || tok.length < 2) continue;

    let bestMatch = null;
    let bestScore = 0;

    for (const tm of teammates) {
      const nameLow = tm.name.toLowerCase();
      const aliases = Array.isArray(tm.aliases) ? tm.aliases : [nameLow];

      // 1. Exact name or alias match
      if (tok === nameLow || tok === tm.id || aliases.includes(tok)) {
        bestMatch = tm;
        bestScore = 100;
        break;
      }

      // 2. Phonetic or <=1 edit distance match against name/aliases (only for tokens >= 3 chars)
      if (tok.length >= 3) {
        const tokPhonetic = phoneticKey(tok);
        const namePhonetic = phoneticKey(nameLow);
        if (tokPhonetic && namePhonetic && tokPhonetic === namePhonetic && editDistance(tok, nameLow) <= 2) {
          if (85 > bestScore) {
            bestMatch = tm;
            bestScore = 85;
          }
          continue;
        }
        const dist = editDistance(tok, nameLow);
        if (dist === 1 && Math.abs(tok.length - nameLow.length) <= 1) {
          if (80 > bestScore) {
            bestMatch = tm;
            bestScore = 80;
          }
        }
      }
    }

    if (bestMatch && bestScore >= 80 && !seenIds.has(bestMatch.id)) {
      seenIds.add(bestMatch.id);
      mentions.push({ id: bestMatch.id, index: idx, score: bestScore });
    }
  }

  return mentions;
}

function hasSquadAddress(normalizedText) {
  if (!normalizedText) return false;
  for (const phrase of SQUAD_ADDRESS_PHRASES) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'i');
    if (re.test(normalizedText)) return true;
  }
  return false;
}

function looksLikeFollowUp(normalizedText) {
  if (!normalizedText) return false;
  for (const sig of FOLLOW_UP_SIGNALS) {
    if (normalizedText.includes(sig)) return true;
  }
  const wordCount = normalizedText.split(/\s+/).filter(Boolean).length;
  return wordCount <= 5;
}

/**
 * Select up to `limit` responders for squad-wide questions without ever triggering all 4 at once.
 */
export function selectSquadResponders(teammates, { aliveIds = null, cursor = 0, limit = CLASH_VOICE_DEFAULTS.maxSquadResponders } = {}) {
  const roster = Array.isArray(teammates) ? teammates : [];
  if (!roster.length) return [];
  const cap = Math.max(1, Math.min(3, roster.length - 1, limit));

  const aliveSet = aliveIds ? new Set(aliveIds) : null;
  const preferred = aliveSet
    ? roster.filter((t) => aliveSet.has(t.id))
    : roster;
  const pool = preferred.length >= cap ? preferred : roster;

  const picked = [];
  const start = ((cursor % pool.length) + pool.length) % pool.length;
  for (let i = 0; i < cap && i < pool.length; i++) {
    picked.push(pool[(start + i) % pool.length].id);
  }
  return picked;
}

/**
 * Pure deterministic name & context routing on transcript text.
 */
export function matchAddressedTeammates(transcript, teammates, options = {}) {
  const {
    lastSpeakerId = null,
    lastInteractionAt = 0,
    nowMs = Date.now(),
    aliveIds = null,
    speakerCursor = 0,
    followUpWindowMs = CLASH_VOICE_DEFAULTS.followUpWindowMs,
  } = options;

  const validIds = new Set((teammates || []).map((t) => t.id));
  const normalized = normalizeSpeechText(transcript);
  if (!normalized) {
    return { mode: 'noop', targetIds: [], matchedBy: 'empty', ambiguous: false };
  }

  const mentions = findTeammateMentions(normalized, teammates);
  if (mentions.length === 1) {
    return {
      mode: 'single',
      targetIds: [mentions[0].id],
      matchedBy: 'name',
      ambiguous: false,
    };
  }
  if (mentions.length > 1) {
    return {
      mode: 'multi',
      targetIds: mentions.slice(0, 3).map((m) => m.id),
      matchedBy: 'explicit_multi',
      ambiguous: false,
    };
  }

  if (hasSquadAddress(normalized)) {
    return {
      mode: 'squad',
      targetIds: selectSquadResponders(teammates, { aliveIds, cursor: speakerCursor }),
      matchedBy: 'squad_keyword',
      ambiguous: false,
    };
  }

  const recentEnough = Boolean(
    lastSpeakerId &&
    validIds.has(lastSpeakerId) &&
    lastInteractionAt > 0 &&
    (nowMs - lastInteractionAt) <= followUpWindowMs
  );

  if (recentEnough && looksLikeFollowUp(normalized)) {
    return {
      mode: 'followup',
      targetIds: [lastSpeakerId],
      matchedBy: 'context',
      ambiguous: false,
    };
  }

  // Uncertain who the player is talking to: pick one teammate (recent speaker or cursor) to ask briefly.
  const clarifier = (lastSpeakerId && validIds.has(lastSpeakerId))
    ? lastSpeakerId
    : selectSquadResponders(teammates, { aliveIds, cursor: speakerCursor, limit: 1 })[0];

  return {
    mode: 'clarify',
    targetIds: clarifier ? [clarifier] : [],
    matchedBy: 'uncertain',
    ambiguous: true,
  };
}

/**
 * Reconciles deterministic text routing with multimodal LLM routing from Gemini audio inspection.
 * Deterministic explicit name matches always win to guarantee single-teammate exclusivity and prevent duplicates.
 */
export function reconcileRouting({
  transcript = '',
  llmRouting = null,
  teammates = [],
  lastSpeakerId = null,
  lastInteractionAt = 0,
  nowMs = Date.now(),
  aliveIds = null,
  speakerCursor = 0,
}) {
  const validIds = new Set(teammates.map((t) => t.id));
  const det = matchAddressedTeammates(transcript, teammates, {
    lastSpeakerId,
    lastInteractionAt,
    nowMs,
    aliveIds,
    speakerCursor,
  });

  if (det.mode === 'noop') return det;

  // Explicit name or multi-name match from transcript is authoritative.
  if (det.mode === 'single' || det.mode === 'multi' || det.mode === 'squad') {
    return det;
  }

  // If deterministic match didn't see a name, check if multimodal audio hearing caught a subtle name or squad cue.
  const llmMode = String(llmRouting?.mode || '').toLowerCase();
  const llmTargets = Array.isArray(llmRouting?.targetIds)
    ? [...new Set(llmRouting.targetIds.map((id) => String(id).toLowerCase()).filter((id) => validIds.has(id)))]
    : [];

  if (llmMode === 'single' && llmTargets.length === 1) {
    return { mode: 'single', targetIds: llmTargets, matchedBy: 'audio_name', ambiguous: false };
  }

  if (llmMode === 'squad') {
    const picked = llmTargets.length >= 2 && llmTargets.length <= 3
      ? llmTargets
      : selectSquadResponders(teammates, { aliveIds, cursor: speakerCursor });
    return { mode: 'squad', targetIds: picked, matchedBy: 'audio_squad', ambiguous: false };
  }

  if (llmMode === 'followup' && llmTargets.length === 1 && lastSpeakerId && llmTargets[0] === lastSpeakerId) {
    return { mode: 'followup', targetIds: [lastSpeakerId], matchedBy: 'audio_context', ambiguous: false };
  }

  if (det.mode === 'followup') {
    return det;
  }

  return det;
}
