import { createHash } from 'node:crypto';
import {
  CLASH_VOICE_DEFAULTS,
  normalizeClashTeammates,
} from '../../src/config/clashAiSquad.js';
import { reconcileRouting } from '../../src/ai/clashRouting.js';
import { inspectHmacToken, verifyFirebaseBearer } from './auth.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_CONVERSE_MODEL = process.env.GEMINI_CONVERSE_MODEL || 'gemini-3.5-flash-lite';
const DEFAULT_TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts';
const MAX_REQUEST_BYTES = 2_500_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 24;
const DEDUP_WINDOW_MS = 2_500;

const rateBuckets = new Map();
const recentHashes = new Map();
const keyCooldownUntil = new Map();
let activeKeyIndex = 0;

export function getGeminiApiKeys() {
  const rawList = [];
  const multi = String(process.env.GEMINI_API_KEYS || '').trim();
  if (multi) {
    for (const part of multi.split(/[\s,;]+/)) {
      const k = part.trim();
      if (k) rawList.push(k);
    }
  }
  const singleEnvNames = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEY_1',
    'GEMINI_API_KEY_2',
    'GEMINI_API_KEY_3',
    'GEMINI_API_KEY_4',
    'GEMINI_API_KEY_5',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY_2',
    'GOOGLE_GENERATIVE_AI_API_KEY_3',
  ];
  for (const name of singleEnvNames) {
    const val = String(process.env[name] || '').trim();
    if (val) rawList.push(val);
  }
  return [...new Set(rawList)];
}

export function resetClashAiKeyState() {
  keyCooldownUntil.clear();
  activeKeyIndex = 0;
}

function getOrderedApiKeys() {
  const keys = getGeminiApiKeys();
  if (keys.length <= 1) return keys;
  const now = Date.now();
  const start = activeKeyIndex % keys.length;
  const rotated = [];
  for (let i = 0; i < keys.length; i++) {
    rotated.push(keys[(start + i) % keys.length]);
  }
  const healthy = rotated.filter((k) => (keyCooldownUntil.get(k) || 0) <= now);
  const cooling = rotated
    .filter((k) => (keyCooldownUntil.get(k) || 0) > now)
    .sort((a, b) => (keyCooldownUntil.get(a) || 0) - (keyCooldownUntil.get(b) || 0));
  return [...healthy, ...cooling];
}

function shouldFailoverError(err) {
  const s = Number(err?.status);
  if (!Number.isFinite(s) || s === 0) return true; // network error / timeout
  return s === 429 || s === 401 || s === 403 || s >= 500;
}

function cooldownMsForError(err) {
  const s = Number(err?.status);
  if (s === 429) {
    const ra = Number(err?.retryAfterSec);
    if (Number.isFinite(ra) && ra > 0) return Math.min(300_000, Math.max(15_000, ra * 1000));
    return 60_000;
  }
  if (s === 401 || s === 403) return 300_000;
  return 15_000;
}

function getClientIp(req) {
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function isLoopbackHost(req) {
  const host = String(req.headers?.host || '').toLowerCase();
  const ip = getClientIp(req);
  return (
    host.startsWith('localhost') ||
    host.startsWith('127.0.0.1') ||
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1'
  );
}

async function authorizeRequest(req) {
  const authHeader = String(req.headers?.authorization || '');
  if (/^Bearer\s+\S+/i.test(authHeader)) {
    const user = await verifyFirebaseBearer(req);
    return { uid: user.uid, source: 'firebase' };
  }

  const sessionToken = String(req.headers?.['x-game-session'] || '').trim();
  if (sessionToken) {
    const inspected = inspectHmacToken(sessionToken);
    if (inspected.ok && inspected.data?.role === 'play') {
      return { uid: inspected.data.uid || inspected.data.sessionId || 'session', source: 'session' };
    }
  }

  const requireAuth = process.env.CLASH_AI_REQUIRE_AUTH === 'true';
  if (!requireAuth && isLoopbackHost(req)) {
    return { uid: `local:${getClientIp(req)}`, source: 'loopback' };
  }

  throw Object.assign(new Error('Authentication required for Clash Squad AI comms.'), { status: 401 });
}

function checkRateLimit(bucketKey) {
  const now = Date.now();
  let bucket = rateBuckets.get(bucketKey);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    bucket = { windowStart: now, count: 0 };
    rateBuckets.set(bucketKey, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterMs = Math.max(1000, RATE_LIMIT_WINDOW_MS - (now - bucket.windowStart));
    return { allowed: false, retryAfterMs };
  }
  if (rateBuckets.size > 500) {
    for (const [k, v] of rateBuckets.entries()) {
      if (now - v.windowStart > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return { allowed: true, retryAfterMs: 0 };
}

function checkDuplicate(dedupKey, payloadSignature) {
  const now = Date.now();
  const prev = recentHashes.get(dedupKey);
  if (prev && prev.sig === payloadSignature && now - prev.at < DEDUP_WINDOW_MS) {
    return true;
  }
  recentHashes.set(dedupKey, { sig: payloadSignature, at: now });
  if (recentHashes.size > 500) {
    for (const [k, v] of recentHashes.entries()) {
      if (now - v.at > DEDUP_WINDOW_MS) recentHashes.delete(k);
    }
  }
  return false;
}

async function readLargeJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_REQUEST_BYTES) {
      throw Object.assign(new Error('Audio payload exceeds maximum allowed size.'), { status: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(raw || '{}');
}

function writeJsonResponse(res, status, data) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(data));
}

function writeNdjsonLine(res, obj) {
  if (!res.writableEnded) {
    res.write(`${JSON.stringify(obj)}\n`);
  }
}

function sanitizeGameContext(raw) {
  const ctx = raw && typeof raw === 'object' ? raw : {};
  const clampNum = (v, lo, hi, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
  };
  const cleanStr = (v, max = 64) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

  const player = ctx.player && typeof ctx.player === 'object' ? ctx.player : {};
  const allies = Array.isArray(ctx.teammates)
    ? ctx.teammates.slice(0, 4).map((t) => ({
        id: cleanStr(t?.id, 20).toLowerCase(),
        name: cleanStr(t?.name, 20),
        alive: Boolean(t?.alive),
        hp: clampNum(t?.hp, 0, 500, 0),
        weapon: cleanStr(t?.weapon, 32),
        goal: cleanStr(t?.goal, 24),
        distanceMeters: Number.isFinite(Number(t?.distanceMeters)) ? Math.round(Number(t.distanceMeters)) : null,
      }))
    : [];
  const events = Array.isArray(ctx.recentEvents)
    ? ctx.recentEvents.slice(-8).map((e) => cleanStr(e, 100)).filter(Boolean)
    : [];

  return {
    mode: cleanStr(ctx.mode || 'Clash Squad', 32),
    map: cleanStr(ctx.map || 'Dockyard', 32),
    round: clampNum(ctx.round, 1, 20, 1),
    phase: cleanStr(ctx.phase || 'live', 16),
    timerSeconds: clampNum(ctx.timerSeconds, 0, 600, 0),
    score: {
      friendly: clampNum(ctx.score?.friendly, 0, 20, 0),
      enemy: clampNum(ctx.score?.enemy, 0, 20, 0),
    },
    player: {
      callsign: cleanStr(player.callsign || 'Player', 24),
      alive: player.alive !== false,
      hp: clampNum(player.hp, 0, 500, 200),
      armor: clampNum(player.armor, 0, 200, 0),
      weapon: cleanStr(player.weapon || 'Rifle', 32),
      credits: clampNum(player.credits, 0, 99999, 0),
    },
    enemiesAlive: clampNum(ctx.enemiesAlive, 0, 8, 4),
    teammates: allies,
    recentEvents: events,
  };
}

function sanitizeContextsByTeammate(raw, teammates) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  const maxTurns = CLASH_VOICE_DEFAULTS.maxHistoryTurnsPerTeammate;
  for (const tm of teammates) {
    const arr = Array.isArray(src[tm.id]) ? src[tm.id] : [];
    out[tm.id] = arr
      .slice(-maxTurns)
      .map((item) => ({
        role: item?.role === 'model' ? 'model' : 'user',
        text: String(item?.text || '').trim().slice(0, 280),
      }))
      .filter((item) => item.text.length > 0);
  }
  return out;
}

async function callGeminiSingle(model, body, apiKey, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = json?.error?.message || `Gemini API returned HTTP ${response.status}`;
      const err = new Error(msg);
      err.status = response.status;
      const ra = response.headers?.get?.('retry-after');
      if (ra) err.retryAfterSec = Number(ra);
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(model, body, timeoutMs = 15_000) {
  const allKeys = getGeminiApiKeys();
  const candidates = getOrderedApiKeys();
  if (!candidates.length) {
    throw Object.assign(new Error('GEMINI_API_KEY is not configured on the server.'), { status: 503 });
  }

  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const key = candidates[i];
    try {
      const res = await callGeminiSingle(model, body, key, timeoutMs);
      const idx = allKeys.indexOf(key);
      if (idx >= 0) activeKeyIndex = idx;
      keyCooldownUntil.delete(key);
      return res;
    } catch (err) {
      lastErr = err;
      if (!shouldFailoverError(err) || i === candidates.length - 1) {
        throw err;
      }
      keyCooldownUntil.set(key, Date.now() + cooldownMsForError(err));
      const nextKey = candidates[i + 1];
      const nextIdx = allKeys.indexOf(nextKey);
      if (nextIdx >= 0) activeKeyIndex = nextIdx;
    }
  }
  throw lastErr || new Error('All Gemini API keys failed.');
}

async function analyzePlayerInput({
  audioBase64,
  audioMimeType,
  textInput,
  teammates,
  lastSpeakerId,
}) {
  const rosterSummary = teammates
    .map((t) => `- id: "${t.id}", name: "${t.name}", likely speech variants: [${t.aliases.slice(0, 6).join(', ')}]`)
    .join('\n');

  const promptText = [
    'You are the voice routing & transcription parser for a 4-teammate tactical game squad in Clash Squad.',
    'Teammates:',
    rosterSummary,
    lastSpeakerId ? `Most recent speaker id: "${lastSpeakerId}"` : 'Most recent speaker id: none',
    '',
    'Task:',
    '1. Listen to the player audio (or read text) and produce an accurate, verbatim transcript in English.',
    '   Pay close attention to teammate names and speech recognition variants (Arin, Kiro, Niko, Rian).',
    '2. Decide who is being addressed:',
    '   - "single": one specific teammate is named or clearly addressed.',
    '   - "squad": the whole squad / everyone / team / guys / anyone is addressed.',
    '   - "followup": no name is mentioned, but this clearly continues talking to the most recent speaker.',
    '   - "ambiguous": no name is mentioned and it is unclear who is being addressed.',
    '   - "noise": silence, breathing, background noise, or unintelligible non-speech.',
    '3. Populate targetIds with the addressed teammate id(s) from the list above.',
  ].join('\n');

  const parts = [{ text: promptText }];
  if (audioBase64) {
    parts.push({
      inlineData: {
        mimeType: audioMimeType || 'audio/wav',
        data: audioBase64,
      },
    });
  } else {
    parts.push({ text: `Player spoken text: "${String(textInput || '').trim()}"` });
  }

  const res = await callGemini(
    DEFAULT_CONVERSE_MODEL,
    {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 180,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            hasSpeech: { type: 'BOOLEAN' },
            transcript: { type: 'STRING' },
            mode: { type: 'STRING', enum: ['single', 'squad', 'followup', 'ambiguous', 'noise'] },
            targetIds: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['hasSpeech', 'transcript', 'mode', 'targetIds'],
        },
        ...(/2\.5/.test(DEFAULT_CONVERSE_MODEL) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    },
    14_000
  );

  const rawText = res?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  try {
    return JSON.parse(rawText);
  } catch {
    return { hasSpeech: Boolean(textInput), transcript: String(textInput || ''), mode: 'ambiguous', targetIds: [] };
  }
}

function formatGameContextForPrompt(gameContext) {
  const p = gameContext.player;
  const squadLines = gameContext.teammates
    .map((t) => `${t.name}: ${t.alive ? `alive (${Math.round(t.hp)} HP, ${t.weapon || 'rifle'}, ${t.goal || 'active'})` : 'eliminated this round'}`)
    .join('; ');
  const recent = gameContext.recentEvents.length
    ? `Recent match events: ${gameContext.recentEvents.join(' | ')}`
    : 'Recent match events: none';

  return [
    `Mode: ${gameContext.mode} | Map: ${gameContext.map} | Round: ${gameContext.round} | Phase: ${gameContext.phase} (${Math.round(gameContext.timerSeconds)}s left)`,
    `Score: Friendly ${gameContext.score.friendly} - ${gameContext.score.enemy} Enemy | Enemies alive: ${gameContext.enemiesAlive}`,
    `Player (${p.callsign}): ${p.alive ? `alive, ${Math.round(p.hp)} HP, ${Math.round(p.armor)} armor, holding ${p.weapon}` : 'eliminated this round'}${gameContext.phase === 'buy' ? `, ${p.credits} credits` : ''}`,
    `Squad status: ${squadLines || '4 AI teammates active'}`,
    recent,
  ].join('\n');
}

async function generateTeammateReply({
  teammate,
  transcript,
  routingMode,
  coResponders,
  history,
  gameContext,
}) {
  const myStatus = gameContext.teammates.find((t) => t.id === teammate.id);
  const statusNote = myStatus && !myStatus.alive
    ? 'Note: You were eliminated in the current round and are observing on squad comms until the next round.'
    : 'Note: You are alive in the current round.';

  let routingDirective = '';
  if (routingMode === 'clarify') {
    routingDirective = 'The player spoke without naming anyone and it is unclear who they meant. Ask a brief, natural 1-sentence clarification asking if they meant you, another teammate (Arin, Kiro, Niko, Rian), or the whole squad.';
  } else if (routingMode === 'squad') {
    const others = coResponders.filter((n) => n !== teammate.name);
    routingDirective = others.length
      ? `The player addressed the entire squad. ${others.join(' and ')} are also responding separately. Give your own short, natural 1-sentence reply without repeating others.`
      : 'The player addressed the squad. Give a short, natural 1-sentence reply.';
  } else {
    routingDirective = 'The player is speaking directly to you. Respond naturally in 1 to 2 concise spoken sentences.';
  }

  const systemText = [
    `You are ${teammate.name} (teammate ID: ${teammate.id}), one of four AI teammates alongside the player in Clash Squad mode of Atomic Frontline.`,
    'Speak like a real human squadmate over voice chat: natural, direct, conversational, and concise (max ~28 words so speech playback stays snappy).',
    'Do not claim any special role or class (never call yourself a medic, scout, veteran, leader, or commander).',
    'Do not use markdown, bullet points, asterisks, stage directions, or sound effects.',
    'Do not invent match events, scores, or enemy positions beyond the provided game state. You cannot alter game state directly.',
    statusNote,
    routingDirective,
    '',
    'Current Clash Squad state:',
    formatGameContextForPrompt(gameContext),
  ].join('\n');

  const contents = [
    ...(history || []).map((turn) => ({
      role: turn.role,
      parts: [{ text: turn.text }],
    })),
    {
      role: 'user',
      parts: [{ text: transcript }],
    },
  ];

  const res = await callGemini(
    DEFAULT_CONVERSE_MODEL,
    {
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
      generationConfig: {
        temperature: 0.72,
        maxOutputTokens: 120,
        ...(/2\.5/.test(DEFAULT_CONVERSE_MODEL) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    },
    12_000
  );

  const text = (res?.candidates?.[0]?.content?.parts || [])
    .map((p) => p?.text || '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  return text || `${teammate.name} on comms, copy.`;
}

function parseSampleRateFromMime(mimeType) {
  const m = String(mimeType || '').match(/rate=(\d+)/i);
  const parsed = m ? Number(m[1]) : 24000;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24000;
}

async function synthesizeTeammateVoice({ text, voiceName }) {
  try {
    const res = await callGemini(
      DEFAULT_TTS_MODEL,
      {
        contents: [
          {
            role: 'user',
            parts: [{ text: String(text || '').trim() }],
          },
        ],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: voiceName || 'Puck',
              },
            },
          },
        },
      },
      16_000
    );

    const parts = res?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p?.inlineData?.data);
    if (!audioPart) {
      return { audioBase64: null, mimeType: null, sampleRate: 24000, ttsError: 'No audio returned by TTS model.' };
    }
    const mimeType = audioPart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000';
    return {
      audioBase64: audioPart.inlineData.data,
      mimeType,
      sampleRate: parseSampleRateFromMime(mimeType),
      ttsError: null,
    };
  } catch (err) {
    return {
      audioBase64: null,
      mimeType: null,
      sampleRate: 24000,
      ttsError: err?.message || 'Voice synthesis failed.',
    };
  }
}

export async function handleClashAiStatus(req, res) {
  if (req.method !== 'GET') {
    return writeJsonResponse(res, 405, { error: 'Method not allowed.' });
  }
  const keys = getGeminiApiKeys();
  return writeJsonResponse(res, 200, {
    configured: keys.length > 0,
    keyCount: keys.length,
    converseModel: DEFAULT_CONVERSE_MODEL,
    ttsModel: DEFAULT_TTS_MODEL,
    teammates: normalizeClashTeammates().map((t) => ({
      id: t.id,
      name: t.name,
      voiceName: t.voiceName,
    })),
  });
}

export async function handleClashAiConverse(req, res) {
  if (req.method !== 'POST') {
    return writeJsonResponse(res, 405, { error: 'Method not allowed.' });
  }

  let auth;
  try {
    auth = await authorizeRequest(req);
  } catch (err) {
    return writeJsonResponse(res, err?.status || 401, { error: err?.message || 'Unauthorized.' });
  }

  const keys = getGeminiApiKeys();
  if (!keys.length) {
    return writeJsonResponse(res, 503, {
      error: 'GEMINI_API_KEY is not configured on the server.',
      code: 'AI_UNCONFIGURED',
    });
  }

  const rl = checkRateLimit(auth.uid);
  if (!rl.allowed) {
    return writeJsonResponse(res, 429, {
      error: 'Too many voice requests. Please wait a moment before speaking again.',
      code: 'RATE_LIMITED',
      retryAfterMs: rl.retryAfterMs,
    });
  }

  let body;
  try {
    body = await readLargeJsonBody(req);
  } catch (err) {
    return writeJsonResponse(res, err?.status || 400, { error: err?.message || 'Invalid JSON body.' });
  }

  const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
  const audioMimeType = typeof body.audioMimeType === 'string' ? body.audioMimeType.trim() : 'audio/wav';
  const textInput = typeof body.textInput === 'string' ? body.textInput.trim().slice(0, 400) : '';

  if (!audioBase64 && !textInput) {
    return writeJsonResponse(res, 400, { error: 'Either audioBase64 or textInput is required.' });
  }
  if (audioBase64 && !/^audio\/(wav|wave|x-wav|webm|ogg|mp4|mpeg|pcm)/i.test(audioMimeType)) {
    return writeJsonResponse(res, 400, { error: 'Unsupported audio mimeType.' });
  }

  const sig = createHash('sha256')
    .update(audioBase64 ? audioBase64.slice(0, 8192) + `:${audioBase64.length}` : textInput.toLowerCase())
    .digest('hex');
  if (checkDuplicate(auth.uid, sig)) {
    return writeJsonResponse(res, 200, { type: 'noop', reason: 'duplicate' });
  }

  const teammates = normalizeClashTeammates(body.teammates);
  const gameContext = sanitizeGameContext(body.gameContext);
  const contextsByTeammate = sanitizeContextsByTeammate(body.contextsByTeammate, teammates);
  const lastSpeakerId = typeof body.lastSpeakerId === 'string' ? body.lastSpeakerId.trim().toLowerCase() : null;
  const lastInteractionAt = Number.isFinite(Number(body.lastInteractionAt)) ? Number(body.lastInteractionAt) : 0;
  const speakerCursor = Number.isFinite(Number(body.speakerCursor)) ? Number(body.speakerCursor) : 0;
  const skipTts = body.skipTts === true;

  try {
    const parsed = await analyzePlayerInput({
      audioBase64,
      audioMimeType,
      textInput,
      teammates,
      lastSpeakerId,
    });

    const transcript = String(parsed?.transcript || textInput || '').trim();
    if (!parsed?.hasSpeech || !transcript || parsed.mode === 'noise') {
      return writeJsonResponse(res, 200, { type: 'noop', reason: 'no_speech', transcript: '' });
    }

    const aliveIds = gameContext.teammates.filter((t) => t.alive).map((t) => t.id);
    const routing = reconcileRouting({
      transcript,
      llmRouting: parsed,
      teammates,
      lastSpeakerId,
      lastInteractionAt,
      nowMs: Date.now(),
      aliveIds: aliveIds.length ? aliveIds : null,
      speakerCursor,
    });

    if (routing.mode === 'noop' || !routing.targetIds.length) {
      return writeJsonResponse(res, 200, { type: 'noop', reason: 'no_target', transcript });
    }

    // Stream NDJSON so the client receives routing immediately and plays each teammate sequentially as ready.
    res.statusCode = 200;
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');

    writeNdjsonLine(res, {
      type: 'routing',
      transcript,
      routing,
    });

    const targetTeammates = routing.targetIds
      .map((id) => teammates.find((t) => t.id === id))
      .filter(Boolean);
    const coResponderNames = targetTeammates.map((t) => t.name);

    const turnPromises = targetTeammates.map(async (tm) => {
      const replyText = await generateTeammateReply({
        teammate: tm,
        transcript,
        routingMode: routing.mode,
        coResponders: coResponderNames,
        history: contextsByTeammate[tm.id] || [],
        gameContext,
      });

      const speech = skipTts
        ? { audioBase64: null, mimeType: null, sampleRate: 24000, ttsError: null }
        : await synthesizeTeammateVoice({
            text: replyText,
            voiceName: tm.voiceName,
          });

      return {
        type: 'turn',
        teammateId: tm.id,
        teammateName: tm.name,
        voiceName: tm.voiceName,
        text: replyText,
        audioBase64: speech.audioBase64,
        mimeType: speech.mimeType,
        sampleRate: speech.sampleRate,
        ttsError: speech.ttsError,
      };
    });

    const resolvedTurns = [];
    for (const turnPromise of turnPromises) {
      const turn = await turnPromise;
      resolvedTurns.push(turn);
      writeNdjsonLine(res, turn);
    }

    const nextLastSpeaker = routing.mode === 'clarify'
      ? lastSpeakerId
      : resolvedTurns[resolvedTurns.length - 1]?.teammateId || lastSpeakerId;

    writeNdjsonLine(res, {
      type: 'done',
      lastSpeakerId: nextLastSpeaker || null,
      routingMode: routing.mode,
    });
    res.end();
  } catch (err) {
    const status = err?.status || 502;
    const msg = err?.message || 'AI conversation service temporarily unavailable.';
    if (!res.headersSent) {
      return writeJsonResponse(res, status, { error: msg, code: status === 429 ? 'GEMINI_RATE_LIMIT' : 'AI_UPSTREAM_ERROR' });
    }
    writeNdjsonLine(res, { type: 'error', error: msg });
    res.end();
  }
}
