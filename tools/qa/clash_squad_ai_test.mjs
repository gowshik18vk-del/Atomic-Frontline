#!/usr/bin/env node
/**
 * Automated verification suite for Clash Squad AI Voice Teammates.
 * Tests:
 *  1. Configurable 4-teammate roster & forbidden-name validation
 *  2. Deterministic + phonetic name-based routing, squad routing, context follow-up & clarification
 *  3. Audio downsampling & WAV encoding
 *  4. Backend API auth, validation, rate-limiting, deduplication, isolated contexts & TTS voice routing
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {
  DEFAULT_CLASH_TEAMMATES,
  normalizeClashTeammates,
} from '../../src/config/clashAiSquad.js';
import {
  extractNpcCommands,
  matchAddressedTeammates,
  reconcileRouting,
} from '../../src/ai/clashRouting.js';
import {
  arrayBufferToBase64,
  decodeWavPcm16,
  downsampleToInt16,
  encodeWavFromInt16,
} from '../../src/ai/ClashSquadVoiceClient.js';
import {
  getGeminiApiKeys,
  handleClashAiConverse,
  handleClashAiStatus,
  resetClashAiKeyState,
  setLiveVoiceTransportForTests,
} from '../../api/_lib/clashAi.js';

function mockReq({ method = 'GET', url = '/api/clash-ai/status', headers = {}, body = null } = {}) {
  const payload = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = { host: '127.0.0.1:5173', ...headers };
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function mockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  const chunks = [];
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.write = (c) => {
    res.headersSent = true;
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  };
  res.end = (c) => {
    if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
  };
  res.text = () => Buffer.concat(chunks).toString('utf8');
  res.json = () => JSON.parse(res.text());
  return res;
}

async function runTests() {
  // 1. Teammate Config
  assert.equal(DEFAULT_CLASH_TEAMMATES.length, 4);
  assert.deepEqual(
    DEFAULT_CLASH_TEAMMATES.map((t) => t.name),
    ['Arin', 'Kiro', 'Niko', 'Rian']
  );
  const voiceSet = new Set(DEFAULT_CLASH_TEAMMATES.map((t) => t.voiceName));
  assert.equal(voiceSet.size, 4, 'Each teammate must have a distinct default voice');

  const customized = normalizeClashTeammates([
    { id: 'arin', name: 'Atomic', voiceName: 'Aoede' }, // Forbidden name must revert
    { id: 'kiro', name: 'Kael', voiceName: 'Orus' },
  ]);
  assert.equal(customized[0].name, 'Arin', '"Atomic" must not be accepted as a teammate name');
  assert.equal(customized[1].name, 'Kael', 'Configurable teammate renaming must work');
  assert.equal(customized[1].voiceName, 'Orus', 'Configurable teammate voice must work');

  // 2. Name-Based Routing & Phonetic/STT Variants
  const tm = DEFAULT_CLASH_TEAMMATES;
  assert.deepEqual(matchAddressedTeammates('Kiro, can you hear me?', tm).targetIds, ['kiro']);
  assert.deepEqual(matchAddressedTeammates('Arin, what do you think?', tm).targetIds, ['arin']);
  assert.deepEqual(matchAddressedTeammates('Niko, are you there?', tm).targetIds, ['niko']);
  assert.deepEqual(matchAddressedTeammates('Rian, hold the left flank', tm).targetIds, ['rian']);

  // STT / pronunciation error recovery (including "Hero" -> Kiro and "Rin" -> Rian)
  assert.deepEqual(matchAddressedTeammates('Hero, can you hear me?', tm).targetIds, ['kiro']);
  assert.deepEqual(matchAddressedTeammates('Rin, are you there?', tm).targetIds, ['rian']);
  assert.deepEqual(matchAddressedTeammates('Aaron, watch mid', tm).targetIds, ['arin']);
  assert.deepEqual(matchAddressedTeammates('Nico are you ready', tm).targetIds, ['niko']);
  assert.deepEqual(matchAddressedTeammates('Ryan fall back', tm).targetIds, ['rian']);

  // NPC Command Extraction ("Hero, come to me" -> follow Kiro; "Everyone, come to me" -> follow all 4)
  const heroFollowRoute = matchAddressedTeammates('Hero, come to me', tm);
  assert.deepEqual(extractNpcCommands('Hero, come to me', heroFollowRoute, tm), [{ targetId: 'kiro', action: 'follow' }]);
  const rinHoldRoute = matchAddressedTeammates('Rin, hold here', tm);
  assert.deepEqual(extractNpcCommands('Rin, hold here', rinHoldRoute, tm), [{ targetId: 'rian', action: 'hold' }]);
  const squadFollowRoute = matchAddressedTeammates('Everyone, come to me', tm);
  assert.deepEqual(
    extractNpcCommands('Everyone, come to me', squadFollowRoute, tm),
    [{ targetId: 'arin', action: 'follow' }, { targetId: 'kiro', action: 'follow' }, { targetId: 'niko', action: 'follow' }, { targetId: 'rian', action: 'follow' }]
  );

  // Squad-wide addressing: multiple participate, never all 4 at once, no duplicates
  const squadRoute = matchAddressedTeammates('Everyone, can you hear me?', tm, {
    aliveIds: ['arin', 'kiro', 'niko', 'rian'],
    speakerCursor: 0,
  });
  assert.equal(squadRoute.mode, 'squad');
  assert.ok(squadRoute.targetIds.length >= 2 && squadRoute.targetIds.length <= 3);
  assert.equal(new Set(squadRoute.targetIds).size, squadRoute.targetIds.length);

  // Follow-up context routing
  const now = Date.now();
  const follow = matchAddressedTeammates('Copy that, watch the door', tm, {
    lastSpeakerId: 'kiro',
    lastInteractionAt: now - 4000,
    nowMs: now,
  });
  assert.equal(follow.mode, 'followup');
  assert.deepEqual(follow.targetIds, ['kiro']);

  // Ambiguous without prior context -> brief clarification
  const clarify = matchAddressedTeammates('What is our plan for this round?', tm, {
    lastSpeakerId: null,
    lastInteractionAt: 0,
    nowMs: now,
  });
  assert.equal(clarify.mode, 'clarify');
  assert.equal(clarify.ambiguous, true);
  assert.equal(clarify.targetIds.length, 1);

  // Explicit single name overrides noisy LLM multi-target guess
  const reconciled = reconcileRouting({
    transcript: 'Niko, cover the crate',
    llmRouting: { mode: 'squad', targetIds: ['arin', 'kiro', 'niko'] },
    teammates: tm,
  });
  assert.equal(reconciled.mode, 'single');
  assert.deepEqual(reconciled.targetIds, ['niko']);

  // 3. Audio Downsampling & WAV Encoding
  const float48k = new Float32Array(4800);
  for (let i = 0; i < float48k.length; i++) float48k[i] = Math.sin((i / 48000) * 440 * Math.PI * 2) * 0.5;
  const pcm16k = downsampleToInt16(float48k, 48000, 16000);
  assert.equal(pcm16k.length, 1600);
  const wav = encodeWavFromInt16(pcm16k, 16000);
  assert.equal(wav.byteLength, 44 + 1600 * 2);
  const wavView = new DataView(wav);
  assert.equal(String.fromCharCode(wavView.getUint8(0), wavView.getUint8(1), wavView.getUint8(2), wavView.getUint8(3)), 'RIFF');
  assert.ok(arrayBufferToBase64(wav).length > 100);

  // WAV parser must ignore trailing C2PA metadata chunk and decode exact PCM sample count
  const c2paChunk = Buffer.from('C2PA\x08\x00\x00\x00testmeta');
  const wavWithC2pa = Buffer.concat([Buffer.from(wav), c2paChunk]);
  wavWithC2pa.writeUInt32LE(wavWithC2pa.length - 8, 4);
  const decodedWav = decodeWavPcm16(wavWithC2pa);
  assert.ok(decodedWav);
  assert.equal(decodedWav.sampleRate, 16000);
  assert.equal(decodedWav.samples.length, 1600);

  // 4. Backend Status & Unconfigured Safety
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  {
    const res = mockRes();
    await handleClashAiStatus(mockReq({ method: 'GET' }), res);
    assert.equal(res.statusCode, 200);
    const data = res.json();
    assert.equal(data.configured, false);
    assert.equal(data.teammates.length, 4);
  }
  {
    const res = mockRes();
    await handleClashAiConverse(
      mockReq({ method: 'POST', url: '/api/clash-ai/converse', body: { textInput: 'Kiro, status?' } }),
      res
    );
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, 'AI_UNCONFIGURED');
  }

  // Non-loopback unauthenticated request must be rejected (401)
  {
    const req = mockReq({
      method: 'POST',
      url: '/api/clash-ai/converse',
      headers: { host: 'atomic-frontline.vercel.app' },
      body: { textInput: 'Kiro, status?' },
    });
    req.socket = { remoteAddress: '203.0.113.10' };
    const res = mockRes();
    await handleClashAiConverse(req, res);
    assert.equal(res.statusCode, 401);
  }

  // 5. Mocked Gemini End-to-End Backend Flow (Isolated Contexts + Distinct Voices + Streaming NDJSON)
  process.env.GEMINI_API_KEY = 'test-fake-key-never-exposed';
  const origFetch = globalThis.fetch;
  const geminiCalls = [];
  globalThis.fetch = async (url, init) => {
    const parsedBody = JSON.parse(init.body);
    geminiCalls.push({ url, headers: init.headers, body: parsedBody });

    if (String(url).includes('tts')) {
      const voice = parsedBody?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName;
      const pcm = Buffer.alloc(64, 1).toString('base64');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm } }] } }],
        }),
      };
    }

    // Distinguish Step 1 router vs Step 2 teammate reply via responseMimeType
    if (parsedBody?.generationConfig?.responseMimeType === 'application/json') {
      const spokenPart = parsedBody.contents[0].parts.slice(1).map((p) => p.text || '').join(' ');
      const isSquad = /everyone/i.test(spokenPart);
      const isKiro = /kiro/i.test(spokenPart);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify(
                  isSquad
                    ? { hasSpeech: true, transcript: 'Everyone, can you hear me?', mode: 'squad', targetIds: ['arin', 'niko'] }
                    : isKiro
                      ? { hasSpeech: true, transcript: 'Kiro, can you hear me?', mode: 'single', targetIds: ['kiro'] }
                      : { hasSpeech: true, transcript: 'Arin, check left', mode: 'single', targetIds: ['arin'] }
                ),
              }],
            },
          }],
        }),
      };
    }

    const sys = parsedBody?.systemInstruction?.parts?.[0]?.text || '';
    const who = /You are (\w+)/.exec(sys)?.[1] || 'Teammate';
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: `${who} here, loud and clear.` }] } }],
      }),
    };
  };

  try {
    // Test single-teammate exclusive response & context isolation
    const resSingle = mockRes();
    await handleClashAiConverse(
      mockReq({
        method: 'POST',
        url: '/api/clash-ai/converse',
        body: {
          textInput: 'Kiro, can you hear me?',
          contextsByTeammate: {
            arin: [{ role: 'user', text: 'Arin secret context' }],
            kiro: [{ role: 'user', text: 'Kiro prior question' }],
            niko: [],
            rian: [],
          },
          gameContext: {
            mode: 'Clash Squad',
            round: 2,
            phase: 'live',
            teammates: DEFAULT_CLASH_TEAMMATES.map((t) => ({ id: t.id, name: t.name, alive: true, hp: 200 })),
          },
        },
      }),
      resSingle
    );

    assert.equal(resSingle.statusCode, 200);
    const lines = resSingle.text().trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].type, 'routing');
    assert.deepEqual(lines[0].routing.targetIds, ['kiro']);
    const turns = lines.filter((l) => l.type === 'turn');
    assert.equal(turns.length, 1, 'Only Kiro should respond');
    assert.equal(turns[0].teammateId, 'kiro');
    assert.equal(turns[0].voiceName, 'Puck');
    assert.ok(turns[0].audioBase64);

    // Verify Kiro's LLM call did NOT contain Arin's private context
    const kiroLlmCall = geminiCalls.find(
      (c) => !c.url.includes('tts') && c.body?.systemInstruction?.parts?.[0]?.text?.includes('You are Kiro')
    );
    assert.ok(kiroLlmCall);
    const kiroSerialized = JSON.stringify(kiroLlmCall.body);
    assert.ok(kiroSerialized.includes('Kiro prior question'));
    assert.ok(!kiroSerialized.includes('Arin secret context'));

    // Test squad-wide sequential non-all-4 participation
    const resSquad = mockRes();
    await handleClashAiConverse(
      mockReq({
        method: 'POST',
        url: '/api/clash-ai/converse',
        body: {
          textInput: 'Everyone, can you hear me?',
          speakerCursor: 0,
          gameContext: {
            mode: 'Clash Squad',
            round: 2,
            phase: 'live',
            teammates: DEFAULT_CLASH_TEAMMATES.map((t) => ({ id: t.id, name: t.name, alive: true, hp: 200 })),
          },
        },
      }),
      resSquad
    );
    const squadLines = resSquad.text().trim().split('\n').map((l) => JSON.parse(l));
    const squadTurns = squadLines.filter((l) => l.type === 'turn');
    assert.equal(squadTurns.length, 2, 'Squad request should trigger 2 sequential teammates, not all 4');
    assert.notEqual(squadTurns[0].voiceName, squadTurns[1].voiceName);

    // Deduplication test: identical immediate repeat returns noop duplicate
    const resDup = mockRes();
    await handleClashAiConverse(
      mockReq({
        method: 'POST',
        url: '/api/clash-ai/converse',
        body: { textInput: 'Everyone, can you hear me?' },
      }),
      resDup
    );
    assert.equal(resDup.json().reason, 'duplicate');

    // 6. Multi-key automatic rate-limit failover test
    resetClashAiKeyState();
    process.env.GEMINI_API_KEY = 'fake-primary-key';
    process.env.GEMINI_API_KEY_2 = 'fake-backup-key';
    assert.deepEqual(getGeminiApiKeys(), ['fake-primary-key', 'fake-backup-key']);

    {
      const stRes = mockRes();
      await handleClashAiStatus(mockReq({ method: 'GET' }), stRes);
      assert.equal(stRes.json().keyCount, 2);
    }

    const usedKeys = [];
    const savedMockFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const used = init?.headers?.['x-goog-api-key'];
      usedKeys.push(used);
      if (used === 'fake-primary-key') {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '30' }),
          json: async () => ({ error: { message: 'Quota exceeded' } }),
        };
      }
      return savedMockFetch(url, init);
    };

    const resFailover = mockRes();
    await handleClashAiConverse(
      mockReq({
        method: 'POST',
        url: '/api/clash-ai/converse',
        body: {
          textInput: 'Arin, check left!',
          gameContext: {
            mode: 'Clash Squad',
            round: 3,
            phase: 'live',
            teammates: DEFAULT_CLASH_TEAMMATES.map((t) => ({ id: t.id, name: t.name, alive: true, hp: 200 })),
          },
        },
      }),
      resFailover
    );
    assert.equal(resFailover.statusCode, 200);
    const failoverTurns = resFailover.text().trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'turn');
    assert.equal(failoverTurns.length, 1);
    assert.equal(failoverTurns[0].teammateId, 'arin');
    assert.ok(usedKeys.includes('fake-primary-key'), 'Should try primary key first');
    assert.ok(usedKeys.includes('fake-backup-key'), 'Should automatically switch to backup key on 429');
    // Subsequent call in the same request should stay on healthy backup key without hitting rate-limited key 1 again
    assert.equal(usedKeys.filter((k) => k === 'fake-primary-key').length, 1);

    // 7. Live streaming voice + "Hero, come to me" NPC command test
    const liveVoicesRequested = [];
    setLiveVoiceTransportForTests(async ({ voiceName, onAudioChunk }) => {
      liveVoicesRequested.push(voiceName);
      onAudioChunk(Buffer.alloc(32, 2).toString('base64'), 'audio/pcm;rate=24000', 24000);
      return { streamed: true, receivedBytes: 32 };
    });
    const resHero = mockRes();
    await handleClashAiConverse(
      mockReq({
        method: 'POST',
        url: '/api/clash-ai/converse',
        body: {
          textInput: 'Hero, come to me!',
          gameContext: {
            mode: 'Clash Squad',
            round: 1,
            phase: 'buy',
            teammates: DEFAULT_CLASH_TEAMMATES.map((t) => ({ id: t.id, name: t.name, alive: true, hp: 200 })),
          },
        },
      }),
      resHero
    );
    const heroLines = resHero.text().trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(heroLines[0].type, 'routing');
    assert.deepEqual(heroLines[0].routing.targetIds, ['kiro']);
    assert.deepEqual(heroLines[0].commands, [{ targetId: 'kiro', action: 'follow' }]);
    assert.ok(heroLines.some((l) => l.type === 'turn_start' && l.teammateId === 'kiro'));
    assert.ok(heroLines.some((l) => l.type === 'audio_chunk' && l.teammateId === 'kiro'));
    assert.ok(heroLines.some((l) => l.type === 'turn_end' && l.teammateId === 'kiro'));
    assert.deepEqual(liveVoicesRequested, ['Puck']);
  } finally {
    setLiveVoiceTransportForTests(null);
    globalThis.fetch = origFetch;
    resetClashAiKeyState();
    delete process.env.GEMINI_API_KEY_2;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }

  console.log('clash_squad_ai_test: ALL ASSERTIONS PASSED');
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
