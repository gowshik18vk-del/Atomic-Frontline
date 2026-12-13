import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  CLASH_VOICE_DEFAULTS,
  normalizeClashTeammates,
} from '../../src/config/clashAiSquad.js';
import {
  extractNpcCommands,
  matchAddressedTeammates,
  reconcileRouting,
} from '../../src/ai/clashRouting.js';
import { inspectHmacToken, verifyFirebaseBearer } from './auth.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const DEFAULT_CONVERSE_MODEL = process.env.GEMINI_CONVERSE_MODEL || 'gemini-3.5-flash-lite';
const DEFAULT_LIVE_VOICE_MODEL = process.env.GEMINI_LIVE_VOICE_MODEL || 'gemini-3.1-flash-live-preview';
const DEFAULT_TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';

const MAX_REQUEST_BYTES = 2_500_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const DEDUP_WINDOW_MS = 1_800;

const rateBuckets = new Map();
const recentHashes = new Map();
const keyCooldownUntil = new Map();
let activeKeyIndex = 0;
let liveVoiceTransportOverride = null;

export function setLiveVoiceTransportForTests(fn) {
  liveVoiceTransportOverride = typeof fn === 'function' ? fn : null;
}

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

function isSyntheticTestKey(key) {
  return /^(test-|fake-|mock-)/i.test(String(key || '').trim());
}

function shouldFailoverError(err) {
  const s = Number(err?.status);
  if (!Number.isFinite(s) || s === 0) return true;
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
        order: cleanStr(t?.order, 16),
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

async function callGeminiSingle(model, body, apiKey, timeoutMs = 12_000) {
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

async function callGemini(model, body, timeoutMs = 12_000) {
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

function formatGameContextForPrompt(gameContext) {
  const p = gameContext.player;
  const squadLines = gameContext.teammates
    .map((t) => `${t.name}: ${t.alive ? `alive (${Math.round(t.hp)} HP, ${t.weapon || 'rifle'}, ${t.order || t.goal || 'active'})` : 'eliminated'}`)
    .join('; ');
  const recent = gameContext.recentEvents.length
    ? `Events: ${gameContext.recentEvents.slice(-4).join(' | ')}`
    : '';

  return [
    `Mode: ${gameContext.mode} | Map: ${gameContext.map} | R${gameContext.round} (${gameContext.phase}, ${Math.round(gameContext.timerSeconds)}s)`,
    `Score: Friendly ${gameContext.score.friendly} - ${gameContext.score.enemy} Enemy | Enemies alive: ${gameContext.enemiesAlive}`,
    `Player (${p.callsign}): ${p.alive ? `alive, ${Math.round(p.hp)} HP, ${p.weapon}` : 'down'}${gameContext.phase === 'buy' ? `, ${p.credits}cr` : ''}`,
    `Squad: ${squadLines || '4 active'}`,
    recent,
  ].filter(Boolean).join('\n');
}

async function analyzePlayerInput({
  audioBase64,
  audioMimeType,
  textInput,
  teammates,
  lastSpeakerId,
  gameContext,
}) {
  const rosterSummary = teammates
    .map((t) => `- ${t.id} ("${t.name}"): aliases [${t.aliases.slice(0, 7).join(', ')}]`)
    .join('\n');

  const promptText = [
    'Voice router & squad parser for Atomic Frontline (Clash Squad, 4 AI teammates).',
    'Teammates:',
    rosterSummary,
    lastSpeakerId ? `Last speaker: "${lastSpeakerId}"` : 'Last speaker: none',
    'Context snapshot:',
    formatGameContextForPrompt(gameContext),
    '',
    'Rules:',
    '1. Transcribe English speech accurately. Catch common phonetic STT matches: Arin (Aaron/Erin), Kiro (Hero/Kero/Hiro), Niko (Nico/Neko), Rian (Rin/Ryan/Ren/Ian).',
    '2. Routing mode: "single" (1 named), "squad" (everyone/team/guys/squad), "followup" (continues with last speaker), "ambiguous" (unclear), or "noise" (silence/noise only).',
    '3. npcAction: tactical movement order if requested ("follow" for come/follow/on me/cover me, "hold" for hold/stay/stop, "push" for rush/push/attack, "cover" for fall back/take cover, "free" for roam/cancel, or "none").',
    '4. quickReply: if mode is "single" or "ambiguous", write a crisp, natural <=16-word spoken teammate reply in plain words (confirm any tactical order naturally; no markdown or class labels). Otherwise empty string.',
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
    parts.push({ text: `Player said: "${String(textInput || '').trim()}"` });
  }

  const res = await callGemini(
    DEFAULT_CONVERSE_MODEL,
    {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.15,
        maxOutputTokens: 160,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            hasSpeech: { type: 'BOOLEAN' },
            transcript: { type: 'STRING' },
            mode: { type: 'STRING', enum: ['single', 'squad', 'followup', 'ambiguous', 'noise'] },
            targetIds: { type: 'ARRAY', items: { type: 'STRING' } },
            npcAction: { type: 'STRING', enum: ['none', 'follow', 'hold', 'push', 'cover', 'free'] },
            quickReply: { type: 'STRING' },
          },
          required: ['hasSpeech', 'transcript', 'mode', 'targetIds', 'npcAction', 'quickReply'],
        },
        ...(/2\.5/.test(DEFAULT_CONVERSE_MODEL) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    },
    11_000
  );

  const rawText = res?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  try {
    return JSON.parse(rawText);
  } catch {
    return {
      hasSpeech: Boolean(textInput),
      transcript: String(textInput || ''),
      mode: 'ambiguous',
      targetIds: [],
      npcAction: 'none',
      quickReply: '',
    };
  }
}

async function generateTeammateReply({
  teammate,
  transcript,
  routingMode,
  coResponders,
  history,
  gameContext,
  npcAction = null,
}) {
  const myStatus = gameContext.teammates.find((t) => t.id === teammate.id);
  const statusNote = myStatus && !myStatus.alive
    ? 'You are eliminated this round (observing on radio).'
    : 'You are alive in the round.';

  let routingDirective = '';
  if (routingMode === 'clarify') {
    routingDirective = 'No name was clear; ask a quick 1-sentence question if they meant you, another teammate (Arin, Kiro, Niko, Rian), or the whole squad.';
  } else if (routingMode === 'squad') {
    const others = coResponders.filter((n) => n !== teammate.name);
    routingDirective = others.length
      ? `Player addressed the squad; ${others.join(' and ')} also answer separately. Give your own distinct 1-sentence reply.`
      : 'Player addressed the squad. Give a short 1-sentence reply.';
  } else {
    routingDirective = 'Player is talking directly to you. Reply naturally in 1 crisp spoken sentence (max 18 words).';
  }

  const orderDirective = npcAction
    ? `You are executing this squad order right now: "${npcAction}" (confirm you are doing it naturally).`
    : '';

  const systemText = [
    `You are ${teammate.name} (id: ${teammate.id}), one of four AI teammates in Clash Squad mode of Atomic Frontline.`,
    'Speak like a real human squadmate on radio: natural, direct, crisp (max 18 words).',
    'Never claim roles/classes like medic, scout, veteran, leader, or commander.',
    'Plain spoken words only — no markdown, bullets, asterisks, or stage notes.',
    statusNote,
    routingDirective,
    orderDirective,
    '',
    'Current Clash Squad state:',
    formatGameContextForPrompt(gameContext),
  ].filter(Boolean).join('\n');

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
        temperature: 0.65,
        maxOutputTokens: 70,
        ...(/2\.5/.test(DEFAULT_CONVERSE_MODEL) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      },
    },
    10_000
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

async function runLiveVoiceWithKey({ text, voiceName, apiKey, model, onAudioChunk, timeoutMs = 10_000 }) {
  if (liveVoiceTransportOverride) {
    return liveVoiceTransportOverride({ text, voiceName, apiKey, model, onAudioChunk });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let receivedBytes = 0;
    let pendingBuf = Buffer.alloc(0);
    let sentTurn = false;

    const ws = new WebSocket(GEMINI_LIVE_WS_URL, {
      headers: { 'x-goog-api-key': apiKey },
    });

    const cleanup = () => {
      clearTimeout(timer);
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {}
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      // Flush remaining buffered bytes aligned to 2-byte PCM16 frame
      const aligned = pendingBuf.length - (pendingBuf.length % 2);
      if (aligned > 0) {
        onAudioChunk(pendingBuf.subarray(0, aligned).toString('base64'), 'audio/pcm;rate=24000', 24000);
        pendingBuf = Buffer.alloc(0);
      }
      cleanup();
      if (receivedBytes === 0) {
        reject(Object.assign(new Error('Gemini Live returned empty audio.'), { status: 502 }));
        return;
      }
      resolve({ streamed: true, receivedBytes });
    };

    const timer = setTimeout(() => {
      if (receivedBytes > 0) finish();
      else fail(Object.assign(new Error('Gemini Live voice timeout.'), { status: 504 }));
    }, timeoutMs);

    ws.on('open', () => {
      ws.send(JSON.stringify({
        setup: {
          model: `models/${model}`,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: voiceName || 'Puck' },
              },
            },
            temperature: 0.2,
          },
          systemInstruction: {
            parts: [{
              text: 'Speak the exact user line aloud cleanly with natural tactical radio delivery. Do not add or change words.',
            }],
          },
        },
      }));
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.error) {
        const status = Number(msg.error.code) || 502;
        fail(Object.assign(new Error(msg.error.message || 'Gemini Live error'), { status }));
        return;
      }

      if (msg.setupComplete && !sentTurn) {
        sentTurn = true;
        ws.send(JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: String(text || '').trim() }] }],
            turnComplete: true,
          },
        }));
      }

      const sc = msg.serverContent;
      if (sc?.modelTurn?.parts) {
        for (const part of sc.modelTurn.parts) {
          if (part?.inlineData?.data) {
            const b = Buffer.from(part.inlineData.data, 'base64');
            if (b.length) {
              receivedBytes += b.length;
              pendingBuf = pendingBuf.length ? Buffer.concat([pendingBuf, b]) : b;
              // Emit clean ~200ms (9600 byte) even-aligned PCM16 chunks once buffered
              if (pendingBuf.length >= 9600) {
                const aligned = pendingBuf.length - (pendingBuf.length % 2);
                if (aligned > 0) {
                  onAudioChunk(
                    pendingBuf.subarray(0, aligned).toString('base64'),
                    part.inlineData.mimeType || 'audio/pcm;rate=24000',
                    parseSampleRateFromMime(part.inlineData.mimeType)
                  );
                  pendingBuf = pendingBuf.subarray(aligned);
                }
              }
            }
          }
        }
      }

      if (sc?.turnComplete) {
        finish();
      }
    });

    ws.on('close', (code, reasonBuf) => {
      if (settled) return;
      if (receivedBytes > 0) {
        finish();
      } else {
        const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
        const isQuota = /quota|rate|exceeded|resource_exhausted/i.test(reason) || code === 1008;
        fail(Object.assign(new Error(reason || `Live WebSocket closed (${code})`), { status: isQuota ? 429 : 502 }));
      }
    });

    ws.on('error', (err) => {
      fail(Object.assign(new Error(err?.message || 'Live WebSocket error'), { status: 502 }));
    });
  });
}

async function synthesizeRestVoice({ text, voiceName }) {
  const candidates = [...new Set([
    DEFAULT_TTS_MODEL,
    'gemini-3.8-flash-tts',
    'gemini-3.1-flash-tts-preview',
    'gemini-3.8-flash-lite-tts',
  ])].filter(Boolean);

  let lastErr = null;
  for (const model of candidates) {
    try {
      const res = await callGemini(
        model,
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
        14_000
      );

      const parts = res?.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p?.inlineData?.data);
      if (audioPart) {
        const mimeType = audioPart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000';
        return {
          audioBase64: audioPart.inlineData.data,
          mimeType,
          sampleRate: parseSampleRateFromMime(mimeType),
          ttsError: null,
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }

  return {
    audioBase64: null,
    mimeType: null,
    sampleRate: 24000,
    ttsError: lastErr?.message || 'Voice synthesis failed.',
  };
}

async function deliverTeammateSpeech({
  teammate,
  text,
  res,
  skipTts,
}) {
  if (skipTts) {
    const turn = {
      type: 'turn',
      teammateId: teammate.id,
      teammateName: teammate.name,
      voiceName: teammate.voiceName,
      text,
      audioBase64: null,
      mimeType: null,
      sampleRate: 24000,
      ttsError: null,
    };
    writeNdjsonLine(res, turn);
    return turn;
  }

  const allKeys = getGeminiApiKeys();
  const keys = getOrderedApiKeys();
  const liveDisabled = process.env.CLASH_AI_DISABLE_LIVE === 'true' || process.env.CLASH_AI_LIVE_VOICE === 'false';
  const canTryLive =
    !liveDisabled &&
    (liveVoiceTransportOverride !== null || keys.some((k) => !isSyntheticTestKey(k)));

  if (canTryLive) {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!liveVoiceTransportOverride && isSyntheticTestKey(key)) continue;

      const turnId = randomUUID();
      let startedTurn = false;
      try {
        await runLiveVoiceWithKey({
          text,
          voiceName: teammate.voiceName,
          apiKey: key,
          model: DEFAULT_LIVE_VOICE_MODEL,
          onAudioChunk: (audioBase64, mimeType, sampleRate) => {
            if (!startedTurn) {
              startedTurn = true;
              writeNdjsonLine(res, {
                type: 'turn_start',
                turnId,
                teammateId: teammate.id,
                teammateName: teammate.name,
                voiceName: teammate.voiceName,
                text,
              });
            }
            writeNdjsonLine(res, {
              type: 'audio_chunk',
              turnId,
              teammateId: teammate.id,
              audioBase64,
              mimeType,
              sampleRate,
            });
          },
        });

        const idx = allKeys.indexOf(key);
        if (idx >= 0) activeKeyIndex = idx;
        keyCooldownUntil.delete(key);

        writeNdjsonLine(res, {
          type: 'turn_end',
          turnId,
          teammateId: teammate.id,
          teammateName: teammate.name,
          voiceName: teammate.voiceName,
          text,
        });
        return { teammateId: teammate.id, teammateName: teammate.name, voiceName: teammate.voiceName, text, streamed: true };
      } catch (err) {
        if (startedTurn) {
          writeNdjsonLine(res, {
            type: 'turn_end',
            turnId,
            teammateId: teammate.id,
            teammateName: teammate.name,
            voiceName: teammate.voiceName,
            text,
          });
          return { teammateId: teammate.id, teammateName: teammate.name, voiceName: teammate.voiceName, text, streamed: true };
        }
        if (shouldFailoverError(err)) {
          keyCooldownUntil.set(key, Date.now() + cooldownMsForError(err));
        }
      }
    }
  }

  // Fallback to REST TTS model cascade (also handles mocked-fetch tests cleanly)
  const speech = await synthesizeRestVoice({ text, voiceName: teammate.voiceName });
  const turn = {
    type: 'turn',
    teammateId: teammate.id,
    teammateName: teammate.name,
    voiceName: teammate.voiceName,
    text,
    audioBase64: speech.audioBase64,
    mimeType: speech.mimeType,
    sampleRate: speech.sampleRate,
    ttsError: speech.ttsError,
  };
  writeNdjsonLine(res, turn);
  return turn;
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
    liveVoiceModel: DEFAULT_LIVE_VOICE_MODEL,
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
  const aliveIds = gameContext.teammates.filter((t) => t.alive).map((t) => t.id);

  try {
    let parsed = null;
    let transcript = textInput;
    let routing = null;

    // Fast path for explicit text queries: skip Step 1 Gemini call completely when name/squad is deterministic.
    if (!audioBase64 && textInput) {
      const det = matchAddressedTeammates(textInput, teammates, {
        lastSpeakerId,
        lastInteractionAt,
        nowMs: Date.now(),
        aliveIds: aliveIds.length ? aliveIds : null,
        speakerCursor,
      });
      if (det.mode === 'single' || det.mode === 'multi' || det.mode === 'squad') {
        routing = det;
        parsed = { hasSpeech: true, transcript: textInput, mode: det.mode, targetIds: det.targetIds, npcAction: 'none', quickReply: '' };
      }
    }

    if (!routing) {
      parsed = await analyzePlayerInput({
        audioBase64,
        audioMimeType,
        textInput,
        teammates,
        lastSpeakerId,
        gameContext,
      });

      transcript = String(parsed?.transcript || textInput || '').trim();
      if (!parsed?.hasSpeech || !transcript || parsed.mode === 'noise') {
        return writeJsonResponse(res, 200, { type: 'noop', reason: 'no_speech', transcript: '' });
      }

      routing = reconcileRouting({
        transcript,
        llmRouting: parsed,
        teammates,
        lastSpeakerId,
        lastInteractionAt,
        nowMs: Date.now(),
        aliveIds: aliveIds.length ? aliveIds : null,
        speakerCursor,
      });
    }

    if (routing.mode === 'noop' || !routing.targetIds.length) {
      return writeJsonResponse(res, 200, { type: 'noop', reason: 'no_target', transcript });
    }

    const commands = extractNpcCommands(transcript, routing, teammates, parsed?.npcAction);

    // Stream NDJSON immediately so the client gets transcript + NPC commands right away (~0.9s)
    // and begins audio playback as soon as the first chunk streams in.
    res.statusCode = 200;
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');

    writeNdjsonLine(res, {
      type: 'routing',
      transcript,
      routing,
      commands,
    });

    const targetTeammates = routing.targetIds
      .map((id) => teammates.find((t) => t.id === id))
      .filter(Boolean);
    const coResponderNames = targetTeammates.map((t) => t.name);

    // Pre-generate replies in parallel when needed (isolated per teammate context).
    const replyPromises = targetTeammates.map(async (tm) => {
      const hist = contextsByTeammate[tm.id] || [];
      const myCommand = commands.find((c) => c.targetId === tm.id)?.action || null;
      const canReuseQuickReply =
        targetTeammates.length === 1 &&
        hist.length === 0 &&
        parsed?.quickReply &&
        Array.isArray(parsed?.targetIds) &&
        parsed.targetIds.includes(tm.id);

      const text = canReuseQuickReply
        ? String(parsed.quickReply).replace(/\s+/g, ' ').trim()
        : await generateTeammateReply({
            teammate: tm,
            transcript,
            routingMode: routing.mode,
            coResponders: coResponderNames,
            history: hist,
            gameContext,
            npcAction: myCommand,
          });
      return { tm, text };
    });

    const resolvedReplies = await Promise.all(replyPromises);

    // Deliver audio sequentially (streaming first teammate immediately, then second if squad-wide)
    const delivered = [];
    for (const item of resolvedReplies) {
      const resTurn = await deliverTeammateSpeech({
        teammate: item.tm,
        text: item.text,
        res,
        skipTts,
      });
      delivered.push(resTurn);
    }

    const nextLastSpeaker = routing.mode === 'clarify'
      ? lastSpeakerId
      : delivered[delivered.length - 1]?.teammateId || lastSpeakerId;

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
