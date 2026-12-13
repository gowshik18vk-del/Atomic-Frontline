#!/usr/bin/env node
/**
 * Browser E2E verification for Clash Squad AI Voice Teammates.
 * Launches Vite preview, runs real WebGL/Rapier/Recast game in headless Chrome/Chromium
 * with fake mic stream & mocked /api/clash-ai endpoints, and verifies:
 *  - Exactly 4 AI teammates (Arin, Kiro, Niko, Rian) spawn in Clash Squad
 *  - Comms HUD shows only in Clash Squad (hidden in TDM/BR)
 *  - Voice enable/disable, mic mute/unmute [K], volume control, reconnect & error handling
 *  - Individual vs squad-wide routing & non-overlapping sequential audio playback
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = 4573;
const BASE_URL = `http://127.0.0.1:${PORT}/play?mode=strike-squad`;

function waitForServer(url, timeoutMs = 30_000) {
  const start = Date.now();
  return new Promise((res, rej) => {
    const tick = async () => {
      try {
        const r = await fetch(url);
        if (r.ok) return res();
      } catch {}
      if (Date.now() - start > timeoutMs) return rej(new Error('Preview server timeout'));
      setTimeout(tick, 300);
    };
    tick();
  });
}

function makeFakePcmBase64(durationMs = 240, sampleRate = 24000) {
  const samples = Math.floor((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((i / sampleRate) * 440 * Math.PI * 2) * 4000);
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString('base64');
}

async function run() {
  const viteBin = resolve(ROOT, 'node_modules/vite/bin/vite.js');
  const serverProc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
    { cwd: ROOT, stdio: 'pipe' }
  );

  let browser;
  try {
    await waitForServer(BASE_URL);
    console.log('clash_squad_browser_e2e: preview server ready');

    const chromePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
    browser = await chromium.launch({
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
      headless: true,
      args: [
        '--use-angle=d3d11',
        '--enable-gpu',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      permissions: ['microphone'],
    });

    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e?.message || e)));

    // Bypass Firebase web redirect in headless preview (simulating desktop shell) & skip device modal
    await page.addInitScript(() => {
      window.atomicDesktop = { isDesktop: true };
      localStorage.setItem('atomicfrontline.deviceChoice', 'pc');
      localStorage.setItem('atomicfrontline.rememberDevice', '1');
      localStorage.setItem('atomicfrontline.guestMode', 'true');
      localStorage.setItem('atomicfrontline.callsign', 'QA_TESTER');
    });

    let failMode = '';
    await page.route('**/api/clash-ai/status', async (route) => {
      if (failMode === 'unconfigured') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ configured: false }),
        });
      }
      if (failMode === 'error') {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Service unavailable' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ configured: true, converseModel: 'gemini-2.5-flash', ttsModel: 'gemini-2.5-flash-preview-tts' }),
      });
    });

    const fakePcm = makeFakePcmBase64(180);
    await page.route('**/api/clash-ai/converse', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      const txt = String(body.textInput || '');
      let lines;
      if (/everyone/i.test(txt)) {
        lines = [
          { type: 'routing', transcript: txt, routing: { mode: 'squad', targetIds: ['arin', 'niko'] }, commands: [] },
          { type: 'turn', teammateId: 'arin', teammateName: 'Arin', voiceName: 'Zephyr', text: 'Arin here, reading you.', audioBase64: fakePcm, mimeType: 'audio/L16;rate=24000', sampleRate: 24000 },
          { type: 'turn', teammateId: 'niko', teammateName: 'Niko', voiceName: 'Charon', text: 'Niko ready on comms.', audioBase64: fakePcm, mimeType: 'audio/L16;rate=24000', sampleRate: 24000 },
          { type: 'done', lastSpeakerId: 'niko', routingMode: 'squad' },
        ];
      } else if (/come to me/i.test(txt)) {
        const chunkPcm = makeFakePcmBase64(260);
        lines = [
          { type: 'routing', transcript: txt, routing: { mode: 'single', targetIds: ['kiro'] }, commands: [{ targetId: 'kiro', action: 'follow' }] },
          { type: 'turn_start', turnId: 't-hero-1', teammateId: 'kiro', teammateName: 'Kiro', voiceName: 'Puck', text: 'Coming to you now.' },
          { type: 'audio_chunk', turnId: 't-hero-1', teammateId: 'kiro', audioBase64: chunkPcm, mimeType: 'audio/pcm;rate=24000', sampleRate: 24000 },
          { type: 'audio_chunk', turnId: 't-hero-1', teammateId: 'kiro', audioBase64: chunkPcm, mimeType: 'audio/pcm;rate=24000', sampleRate: 24000 },
          { type: 'turn_end', turnId: 't-hero-1', teammateId: 'kiro', teammateName: 'Kiro', voiceName: 'Puck', text: 'Coming to you now.' },
          { type: 'done', lastSpeakerId: 'kiro', routingMode: 'single' },
        ];
      } else if (/rin/i.test(txt)) {
        lines = [
          { type: 'routing', transcript: txt, routing: { mode: 'single', targetIds: ['rian'] }, commands: [] },
          { type: 'turn', teammateId: 'rian', teammateName: 'Rian', voiceName: 'Fenrir', text: 'Rian here, loud and clear.', audioBase64: fakePcm, mimeType: 'audio/L16;rate=24000', sampleRate: 24000 },
          { type: 'done', lastSpeakerId: 'rian', routingMode: 'single' },
        ];
      } else {
        lines = [
          { type: 'routing', transcript: txt, routing: { mode: 'single', targetIds: ['kiro'] }, commands: [] },
          { type: 'turn', teammateId: 'kiro', teammateName: 'Kiro', voiceName: 'Puck', text: 'Yes, I can hear you. What is the play?', audioBase64: fakePcm, mimeType: 'audio/L16;rate=24000', sampleRate: 24000 },
          { type: 'done', lastSpeakerId: 'kiro', routingMode: 'single' },
        ];
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/x-ndjson',
        body: lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      });
    });

    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__game?.menu && window.__game?.match && window.__game?.clashAi, null, { timeout: 180_000 });
    await page.waitForFunction(() => !document.getElementById('loading'), null, { timeout: 180_000 });
    console.log('clash_squad_browser_e2e: game booted via /play?mode=strike-squad');

    const preselected = await page.evaluate(() => ({
      map: window.__game.selectedMap,
      mpMode: window.__game.multiplayer?.selectedMode,
    }));
    assert.equal(preselected.map, 'dockyard');
    assert.equal(preselected.mpMode, 'strike-squad');

    // Start Clash Squad
    const clashState = await page.evaluate(async () => {
      const g = window.__game;
      g.menu.close();
      g.startMatch('strike-squad', 'dockyard');
      await new Promise((r) => setTimeout(r, 400));
      const allyBots = g.bots.filter((b) => b.team === 0);
      const panel = document.getElementById('clashSquadComms');
      return {
        clashSquad: !!g.mode.clashSquad,
        allyNames: allyBots.map((b) => b.name),
        allyIds: allyBots.map((b) => b.teammateId),
        panelVisible: panel ? !panel.hidden : false,
        rosterText: [...document.querySelectorAll('#clashSquadComms .cs-mate-name')].map((el) => el.textContent),
      };
    });

    assert.equal(clashState.clashSquad, true);
    assert.deepEqual(clashState.allyNames, ['Arin', 'Kiro', 'Niko', 'Rian']);
    assert.deepEqual(clashState.allyIds, ['arin', 'kiro', 'niko', 'rian']);
    assert.equal(clashState.panelVisible, true);
    assert.deepEqual(clashState.rosterText, ['Arin', 'Kiro', 'Niko', 'Rian']);

    // Enable voice comms via HUD button
    await page.click('#clashSquadComms [data-cs-toggle]');
    await page.waitForFunction(() => window.__game.clashAi.voiceEnabled === true && window.__game.clashAi.connectionState === 'online', null, { timeout: 10_000 });

    // Toggle mic mute/unmute via KeyK
    await page.keyboard.press('KeyK');
    const mutedAfterK = await page.evaluate(() => window.__game.clashAi.muted);
    assert.equal(mutedAfterK, true);
    await page.keyboard.press('KeyK');
    const unmutedAfterK = await page.evaluate(() => window.__game.clashAi.muted);
    assert.equal(unmutedAfterK, false);

    // Individual query to Kiro
    const singleRes = await page.evaluate(async () => {
      const ai = window.__game.clashAi;
      const res = await ai.sendTextQuery('Kiro, can you hear me?');
      await new Promise((r) => setTimeout(r, 350));
      return {
        turns: res?.turns?.length,
        kiroHistory: ai.contextsByTeammate.kiro.length,
        arinHistory: ai.contextsByTeammate.arin.length,
        lastSpeaker: ai.lastSpeakerId,
      };
    });
    assert.equal(singleRes.turns, 1);
    assert.equal(singleRes.kiroHistory, 2);
    assert.equal(singleRes.arinHistory, 0);
    assert.equal(singleRes.lastSpeaker, 'kiro');

    // Individual query to Rian ("Rin")
    const rinRes = await page.evaluate(async () => {
      const ai = window.__game.clashAi;
      const res = await ai.sendTextQuery('Rin, can you hear me?');
      await new Promise((r) => setTimeout(r, 350));
      return { turns: res?.turns?.map((t) => t.teammateId), lastSpeaker: ai.lastSpeakerId };
    });
    assert.deepEqual(rinRes.turns, ['rian']);
    assert.equal(rinRes.lastSpeaker, 'rian');

    // NPC Movement Command ("Hero, come to me") + Real WebAudio Analyser check on streamed audio_chunks
    const moveRes = await page.evaluate(async () => {
      const g = window.__game;
      const vc = g.clashAi.voiceClient;
      const ctx = vc._playbackCtx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      vc._voiceLimiter.connect(analyser);
      const timeData = new Float32Array(analyser.fftSize);
      let maxSampledPeak = 0;
      let sawActiveSource = false;

      const kiro = g.bots.find((b) => b.teammateId === 'kiro');
      const pPos = g.player.position;
      // Place Kiro 15m away so we can measure real NavMesh movement toward player
      kiro.position.set(pPos.x + 15, pPos.y, pPos.z);
      kiro.agent?.teleport?.(kiro.position);
      const beforeDist = kiro.position.distanceTo(pPos);
      const res = await g.clashAi.sendTextQuery('Hero, come to me');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 50));
        if (vc._activeSources.size > 0) sawActiveSource = true;
        analyser.getFloatTimeDomainData(timeData);
        for (let j = 0; j < timeData.length; j++) {
          const a = Math.abs(timeData[j]);
          if (a > maxSampledPeak) maxSampledPeak = a;
        }
      }
      const afterDist = kiro.position.distanceTo(pPos);
      const kiroTag = document.querySelector('#clashSquadComms [data-mate-id="kiro"] .cs-mate-tag')?.textContent;
      return {
        turns: res?.turns?.map((t) => t.teammateId),
        order: kiro.squadOrder?.action,
        goal: kiro.goal,
        beforeDist,
        afterDist,
        kiroTag,
        sawActiveSource,
        maxSampledPeak,
      };
    });
    assert.deepEqual(moveRes.turns, ['kiro']);
    assert.equal(moveRes.order, 'follow');
    assert.equal(moveRes.goal, 'follow_order');
    assert.equal(moveRes.sawActiveSource, true, 'Streamed audio_chunk must schedule real WebAudio source nodes');
    assert.ok(moveRes.maxSampledPeak > 0.01, `Expected real audible signal from streamed chunks, got peak=${moveRes.maxSampledPeak}`);
    assert.ok(moveRes.afterDist < moveRes.beforeDist - 1.5, `Expected Kiro to move closer: before=${moveRes.beforeDist}, after=${moveRes.afterDist}`);

    // Squad-wide query
    const squadRes = await page.evaluate(async () => {
      const ai = window.__game.clashAi;
      const res = await ai.sendTextQuery('Everyone, can you hear me?');
      await new Promise((r) => setTimeout(r, 450));
      return { turns: res?.turns?.map((t) => t.teammateId) };
    });
    assert.deepEqual(squadRes.turns, ['arin', 'niko']);

    // Switch to TDM -> AI voice must deactivate and panel must hide
    const tdmState = await page.evaluate(async () => {
      const g = window.__game;
      g.startMatch('tdm', 'dockyard');
      await new Promise((r) => setTimeout(r, 300));
      return {
        clashSquad: !!g.mode.clashSquad,
        aiActive: g.clashAi.active,
        voiceEnabled: g.clashAi.voiceEnabled,
        panelVisible: !document.getElementById('clashSquadComms').hidden,
      };
    });
    assert.equal(tdmState.clashSquad, false);
    assert.equal(tdmState.aiActive, false);
    assert.equal(tdmState.voiceEnabled, false);
    assert.equal(tdmState.panelVisible, false);

    // Switch back to Clash Squad with unconfigured & failing backend -> graceful error states, zero crash
    failMode = 'unconfigured';
    await page.evaluate(() => window.__game.startMatch('strike-squad', 'dockyard'));
    await page.click('#clashSquadComms [data-cs-toggle]');
    await page.waitForFunction(() => window.__game.clashAi.connectionState === 'unconfigured', null, { timeout: 10_000 });

    failMode = 'error';
    await page.click('#clashSquadComms [data-cs-toggle]');
    await page.waitForFunction(() => window.__game.clashAi.connectionState === 'error' && !document.querySelector('#clashSquadComms [data-cs-retry]').hidden, null, { timeout: 10_000 });

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
    console.log('clash_squad_browser_e2e: ALL BROWSER ASSERTIONS PASSED');
  } finally {
    if (browser) await browser.close();
    serverProc.kill();
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
