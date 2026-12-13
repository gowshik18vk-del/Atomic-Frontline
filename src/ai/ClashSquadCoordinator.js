/**
 * Clash Squad AI Teammate Coordinator
 *
 * Manages:
 *  - Exclusive activation in Clash Squad mode (zero overhead in all other modes)
 *  - Separate per-teammate conversation histories (Arin, Kiro, Niko, Rian)
 *  - Compact Clash Squad game state & event snapshots (never runs in render loop)
 *  - Async streaming communication with /api/clash-ai/converse
 *  - Graceful offline / API error handling & reconnect status
 */

import {
  CLASH_VOICE_DEFAULTS,
  loadClashAiConfig,
  saveClashAiConfig,
} from '../config/clashAiSquad.js';
import { ClashSquadVoiceClient } from './ClashSquadVoiceClient.js';
import { auth } from '../auth/firebase.js';

export class ClashSquadCoordinator {
  constructor(game) {
    this.game = game;
    const cfg = loadClashAiConfig();
    this.teammates = cfg.teammates;
    this.voiceVolume = cfg.voiceVolume;

    this.active = false;
    this.voiceEnabled = false;
    this.muted = false;
    this.connectionState = 'standby'; // 'standby' | 'connecting' | 'online' | 'offline' | 'error' | 'unconfigured'
    this.statusMessage = 'VOICE COMMS OFF';
    this.speakingTeammateId = null;
    this.thinkingTeammateIds = new Set();
    this.playerSpeechActive = false;
    this.lastTranscript = '';
    this.lastCaption = '';
    this.micLevel = 0;

    this.contextsByTeammate = this._freshContexts();
    this.lastSpeakerId = null;
    this.lastInteractionAt = 0;
    this.speakerCursor = 0;
    this._recentEvents = [];
    this._inFlightController = null;
    this._statusChecked = false;
    this._serverConfigured = null;
    this._lastUtteranceSignature = '';
    this._lastUtteranceAt = 0;

    this.ui = null;
    this.voiceClient = new ClashSquadVoiceClient({
      volume: this.voiceVolume,
      onMicLevel: (lvl) => {
        this.micLevel = lvl;
        this.ui?.setMicLevel?.(lvl);
      },
      onSpeechActive: (active) => {
        this.playerSpeechActive = active;
        this.ui?.renderState?.(this.getSnapshot());
      },
      onUtterance: (payload) => {
        void this._sendUtterance(payload);
      },
      onSpeakStart: (turn) => {
        this.speakingTeammateId = turn.teammateId;
        this.thinkingTeammateIds.delete(turn.teammateId);
        this.lastCaption = `${turn.teammateName}: ${turn.text}`;
        this.game?.audio?.setVoiceDuck?.(true);
        this.ui?.renderState?.(this.getSnapshot());
      },
      onSpeakEnd: () => {
        this.speakingTeammateId = null;
        this.game?.audio?.setVoiceDuck?.(false);
        this.ui?.renderState?.(this.getSnapshot());
      },
    });
  }

  _freshContexts() {
    const map = {};
    for (const tm of this.teammates) map[tm.id] = [];
    return map;
  }

  attachUI(ui) {
    this.ui = ui;
    this.ui?.renderState?.(this.getSnapshot());
  }

  getTeammates() {
    return this.teammates;
  }

  /** Called only when a Clash Squad match begins. */
  activate() {
    if (!this.game?.mode?.clashSquad) return;
    const cfg = loadClashAiConfig();
    this.teammates = cfg.teammates;
    this.voiceVolume = cfg.voiceVolume;
    this.voiceClient.setVolume(this.voiceVolume);

    this.active = true;
    this.contextsByTeammate = this._freshContexts();
    this.lastSpeakerId = null;
    this.lastInteractionAt = 0;
    this.speakerCursor = 0;
    this.speakingTeammateId = null;
    this.thinkingTeammateIds.clear();
    this.lastTranscript = '';
    this.lastCaption = '';
    this._recentEvents = ['Clash Squad match started'];
    this.connectionState = 'standby';
    this.statusMessage = 'VOICE READY · ENABLE TO TALK';
    this.ui?.setVisible?.(true);
    this.ui?.renderState?.(this.getSnapshot());
  }

  /** Releases mic, audio nodes, and aborts pending AI requests when leaving Clash Squad. */
  deactivate() {
    this.active = false;
    this.voiceEnabled = false;
    this.muted = false;
    this.playerSpeechActive = false;
    this.speakingTeammateId = null;
    this.thinkingTeammateIds.clear();
    if (this._inFlightController) {
      try { this._inFlightController.abort(); } catch {}
      this._inFlightController = null;
    }
    this.voiceClient.stopMic();
    this.voiceClient.stopPlayback();
    this.connectionState = 'standby';
    this.statusMessage = 'VOICE COMMS OFF';
    this.ui?.setVisible?.(false);
  }

  onRoundStart(round) {
    if (!this.active) return;
    this.pushEvent(`Round ${round} buy phase started`);
    this.ui?.renderState?.(this.getSnapshot());
  }

  onPhaseChange(phase, round) {
    if (!this.active) return;
    if (phase === 'live') this.pushEvent(`Round ${round} combat live`);
    else if (phase === 'break') this.pushEvent(`Round ${round} ended`);
  }

  onKill(victim, killer, info) {
    if (!this.active || !victim) return;
    const g = this.game;
    const killerName = killer && killer !== victim ? killer.name : 'Environment';
    const vTag = victim === g.player ? 'You' : victim.name;
    const hs = info?.headshot ? ' (headshot)' : '';
    this.pushEvent(`${killerName} eliminated ${vTag}${hs}`);
  }

  pushEvent(text) {
    if (!this.active || !text) return;
    this._recentEvents.push(String(text).slice(0, 96));
    if (this._recentEvents.length > 8) this._recentEvents.shift();
  }

  async checkServerStatus() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this._serverConfigured = false;
      this.connectionState = 'offline';
      this.statusMessage = 'NO INTERNET · BOTS IN AUTONOMOUS MODE';
      this.ui?.renderState?.(this.getSnapshot());
      return false;
    }
    try {
      const res = await fetch('/api/clash-ai/status', { method: 'GET', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        this.connectionState = 'error';
        this.statusMessage = 'AI SERVER UNREACHABLE';
        this.ui?.renderState?.(this.getSnapshot());
        return false;
      }
      this._statusChecked = true;
      this._serverConfigured = Boolean(data.configured);
      if (!data.configured) {
        this.connectionState = 'unconfigured';
        this.statusMessage = 'AI VOICE NOT CONFIGURED ON SERVER';
        this.ui?.renderState?.(this.getSnapshot());
        return false;
      }
      return true;
    } catch {
      this.connectionState = 'offline';
      this.statusMessage = 'CONNECTION LOST · RETRY TO RECONNECT';
      this.ui?.renderState?.(this.getSnapshot());
      return false;
    }
  }

  async setVoiceEnabled(enable) {
    if (!this.active) return false;
    const next = !!enable;
    if (!next) {
      this.voiceEnabled = false;
      this.muted = false;
      this.playerSpeechActive = false;
      if (this._inFlightController) {
        try { this._inFlightController.abort(); } catch {}
        this._inFlightController = null;
      }
      this.thinkingTeammateIds.clear();
      this.voiceClient.stopMic();
      this.voiceClient.stopPlayback();
      this.connectionState = 'standby';
      this.statusMessage = 'VOICE COMMS OFF';
      this.ui?.renderState?.(this.getSnapshot());
      return false;
    }

    this.connectionState = 'connecting';
    this.statusMessage = 'CONNECTING SQUAD COMMS…';
    this.ui?.renderState?.(this.getSnapshot());

    const serverOk = await this.checkServerStatus();
    if (!serverOk) {
      this.voiceEnabled = false;
      this.ui?.renderState?.(this.getSnapshot());
      return false;
    }

    try {
      await this.voiceClient.startMic();
      this.voiceEnabled = true;
      this.muted = false;
      this.voiceClient.setMuted(false);
      this.connectionState = 'online';
      this.statusMessage = 'ONLINE · SAY A TEAMMATE NAME OR "EVERYONE"';
      this.ui?.renderState?.(this.getSnapshot());
      return true;
    } catch (err) {
      this.voiceEnabled = false;
      this.voiceClient.stopMic();
      this.connectionState = 'error';
      this.statusMessage = err?.name === 'NotAllowedError'
        ? 'MIC PERMISSION DENIED'
        : (err?.message || 'MICROPHONE UNAVAILABLE');
      this.ui?.renderState?.(this.getSnapshot());
      return false;
    }
  }

  async toggleVoiceEnabled() {
    return this.setVoiceEnabled(!this.voiceEnabled);
  }

  async toggleMute() {
    if (!this.active) return false;
    if (!this.voiceEnabled) {
      return this.setVoiceEnabled(true);
    }
    this.muted = !this.muted;
    this.voiceClient.setMuted(this.muted);
    this.statusMessage = this.muted
      ? 'MIC MUTED · PRESS [K] TO UNMUTE'
      : 'MIC LIVE · SAY A TEAMMATE NAME';
    this.ui?.renderState?.(this.getSnapshot());
    return !this.muted;
  }

  setVolume(vol) {
    const v = Math.max(0, Math.min(1, Number(vol)));
    if (!Number.isFinite(v)) return;
    this.voiceVolume = v;
    this.voiceClient.setVolume(v);
    saveClashAiConfig({ teammates: this.teammates, voiceVolume: v });
    this.ui?.renderState?.(this.getSnapshot());
  }

  async retryConnection() {
    if (!this.active) return false;
    return this.setVoiceEnabled(true);
  }

  /**
   * Builds a lightweight structured Clash Squad snapshot (no screenshots, no heavy data).
   */
  buildGameContext() {
    const g = this.game;
    const m = g.match;
    const p = g.player;

    const allyBots = new Map();
    let enemiesAlive = 0;
    for (const actor of g.actors || []) {
      if (!actor) continue;
      if (actor.team === 0 && actor.teammateId) {
        allyBots.set(actor.teammateId, actor);
      } else if (actor.team === 1 && actor.alive) {
        enemiesAlive++;
      }
    }

    const teammates = this.teammates.map((tm) => {
      const bot = allyBots.get(tm.id);
      const dist = bot && p?.position && bot.position
        ? Math.round(bot.position.distanceTo(p.position))
        : null;
      return {
        id: tm.id,
        name: tm.name,
        alive: bot ? !!bot.alive : false,
        hp: bot ? Math.round(bot.health || 0) : 0,
        weapon: bot?.weapon?.stats?.name || bot?.weapon?.id || 'Rifle',
        goal: bot?.goal || 'ready',
        order: bot?.squadOrder?.action || '',
        distanceMeters: dist,
      };
    });

    return {
      mode: 'Clash Squad',
      map: g.level?.name || 'Dockyard Harbor',
      round: m?.clashRound || g.mode?.round || 1,
      phase: m?.clashPhase || 'live',
      timerSeconds: Math.max(0, Math.round(m?.clashTimer || 0)),
      score: {
        friendly: g.mode?.score?.[0] || 0,
        enemy: g.mode?.score?.[1] || 0,
      },
      player: {
        callsign: g.multiplayer?.playerName || p?.name || 'Player',
        alive: p?.alive !== false,
        hp: Math.round(p?.health || 0),
        armor: Math.round(p?.armor || 0),
        weapon: g.currentWeapon?.stats?.name || g.currentWeapon?.id || 'Rifle',
        credits: Math.round(m?.clashCoins || 0),
      },
      enemiesAlive,
      teammates,
      recentEvents: [...this._recentEvents],
    };
  }

  async _buildAuthHeaders() {
    const headers = { 'content-type': 'application/json' };
    try {
      const user = auth?.currentUser;
      if (user) {
        const token = await user.getIdToken();
        if (token) headers.authorization = `Bearer ${token}`;
      }
    } catch {
      // Fallback to session token or loopback dev auth
    }
    if (window.__afPlaySessionToken) {
      headers['x-game-session'] = window.__afPlaySessionToken;
    }
    return headers;
  }

  /**
   * Sends a captured voice utterance (or direct text for testing) to the backend orchestrator.
   */
  async sendTextQuery(textInput) {
    const clean = String(textInput || '').trim();
    if (!clean || !this.active) return null;
    return this._sendUtterance({ textInput: clean });
  }

  async _sendUtterance({ audioBase64 = '', audioMimeType = 'audio/wav', textInput = '' }) {
    if (!this.active) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.connectionState = 'offline';
      this.statusMessage = 'OFFLINE · CHECK INTERNET CONNECTION';
      this.ui?.renderState?.(this.getSnapshot());
      return null;
    }

    // Prevent rapid duplicate requests for the same input
    const sig = audioBase64
      ? `a:${audioBase64.length}:${audioBase64.slice(0, 64)}`
      : `t:${textInput.toLowerCase()}`;
    const now = Date.now();
    if (sig === this._lastUtteranceSignature && now - this._lastUtteranceAt < 2000) {
      return null;
    }
    this._lastUtteranceSignature = sig;
    this._lastUtteranceAt = now;

    if (this._inFlightController) {
      try { this._inFlightController.abort(); } catch {}
    }
    const controller = new AbortController();
    this._inFlightController = controller;

    this.statusMessage = 'PROCESSING VOICE…';
    this.ui?.renderState?.(this.getSnapshot());

    try {
      const headers = await this._buildAuthHeaders();
      const response = await fetch('/api/clash-ai/converse', {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          audioBase64: audioBase64 || undefined,
          audioMimeType: audioBase64 ? audioMimeType : undefined,
          textInput: textInput || undefined,
          teammates: this.teammates,
          lastSpeakerId: this.lastSpeakerId,
          lastInteractionAt: this.lastInteractionAt,
          speakerCursor: this.speakerCursor,
          contextsByTeammate: this.contextsByTeammate,
          gameContext: this.buildGameContext(),
        }),
      });

      const contentType = response.headers.get('content-type') || '';
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        if (response.status === 503 && errData?.code === 'AI_UNCONFIGURED') {
          this.connectionState = 'unconfigured';
          this.statusMessage = 'AI VOICE NOT CONFIGURED ON SERVER';
        } else if (response.status === 429) {
          this.connectionState = 'online';
          this.statusMessage = 'RATE LIMITED · WAIT A MOMENT';
        } else if (response.status === 401) {
          this.connectionState = 'error';
          this.statusMessage = 'SIGN-IN REQUIRED FOR AI COMMS';
        } else {
          this.connectionState = 'error';
          this.statusMessage = errData?.error || `AI SERVICE ERROR (${response.status})`;
        }
        this.thinkingTeammateIds.clear();
        this.ui?.renderState?.(this.getSnapshot());
        return null;
      }

      if (contentType.includes('application/json')) {
        const data = await response.json();
        if (data?.type === 'noop') {
          this.connectionState = 'online';
          this.statusMessage = this.muted ? 'MIC MUTED' : 'ONLINE · LISTENING';
          this.ui?.renderState?.(this.getSnapshot());
        }
        return data;
      }

      // Stream NDJSON lines incrementally
      const reader = response.body?.getReader?.();
      if (!reader) return null;
      const decoder = new TextDecoder();
      let buffer = '';
      let currentTranscript = '';
      let currentRouting = null;
      const turns = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }

          if (msg.type === 'routing') {
            currentTranscript = msg.transcript || '';
            currentRouting = msg.routing || null;
            this.lastTranscript = currentTranscript;
            this.thinkingTeammateIds = new Set(currentRouting?.targetIds || []);
            if (Array.isArray(msg.commands) && msg.commands.length) {
              this.applyNpcCommands(msg.commands);
            }
            this.connectionState = 'online';
            this.statusMessage = `YOU: "${currentTranscript.slice(0, 48)}"`;
            this.ui?.renderState?.(this.getSnapshot());
          } else if (msg.type === 'turn_start') {
            this.voiceClient.beginStreamTurn(msg);
          } else if (msg.type === 'audio_chunk') {
            this.voiceClient.pushStreamChunk(msg.turnId, msg.audioBase64, msg.mimeType, msg.sampleRate);
          } else if (msg.type === 'turn_end') {
            turns.push(msg);
            this._recordTeammateTurn(msg.teammateId, currentTranscript, msg.text);
            this.voiceClient.finishStreamTurn(msg.turnId, msg.text);
          } else if (msg.type === 'turn') {
            turns.push(msg);
            this._recordTeammateTurn(msg.teammateId, currentTranscript, msg.text);
            this.voiceClient.enqueueTurn(msg);
          } else if (msg.type === 'done') {
            this.thinkingTeammateIds.clear();
            if (msg.lastSpeakerId) {
              this.lastSpeakerId = msg.lastSpeakerId;
              this.lastInteractionAt = Date.now();
            }
            if (msg.routingMode === 'squad') {
              this.speakerCursor = (this.speakerCursor + 1) % this.teammates.length;
            }
            this.connectionState = 'online';
            this.statusMessage = this.muted ? 'MIC MUTED' : 'ONLINE · LISTENING';
            this.ui?.renderState?.(this.getSnapshot());
          } else if (msg.type === 'error') {
            this.thinkingTeammateIds.clear();
            this.connectionState = 'error';
            this.statusMessage = msg.error || 'AI STREAM ERROR';
            this.ui?.renderState?.(this.getSnapshot());
          }
        }
      }

      return { transcript: currentTranscript, routing: currentRouting, turns };
    } catch (err) {
      if (err?.name === 'AbortError') return null;
      this.thinkingTeammateIds.clear();
      this.connectionState = navigator.onLine === false ? 'offline' : 'error';
      this.statusMessage = navigator.onLine === false
        ? 'OFFLINE · BOTS IN AUTONOMOUS MODE'
        : 'NETWORK ERROR · CLICK RETRY';
      this.ui?.renderState?.(this.getSnapshot());
      return null;
    } finally {
      if (this._inFlightController === controller) {
        this._inFlightController = null;
      }
    }
  }

  /** Apply bounded squad movement orders returned by the Clash Squad AI router. */
  applyNpcCommands(commands) {
    if (!this.active || !this.game?.mode?.clashSquad || !Array.isArray(commands)) return;
    const g = this.game;
    const allyMap = new Map();
    for (const actor of g.actors || []) {
      if (actor?.team === 0 && actor.teammateId) allyMap.set(actor.teammateId, actor);
    }

    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i];
      const bot = allyMap.get(String(cmd?.targetId || '').toLowerCase());
      if (!bot || !bot.alive || typeof bot.setSquadOrder !== 'function') continue;
      const slotIndex = Math.max(0, this.teammates.findIndex((t) => t.id === bot.teammateId));
      bot.setSquadOrder(cmd.action, g.player, slotIndex);
    }
    this.ui?.renderState?.(this.getSnapshot());
  }

  _recordTeammateTurn(teammateId, userText, modelText) {
    if (!teammateId || !this.contextsByTeammate[teammateId]) return;
    const hist = this.contextsByTeammate[teammateId];
    if (userText) hist.push({ role: 'user', text: userText.slice(0, 280) });
    if (modelText) hist.push({ role: 'model', text: modelText.slice(0, 280) });
    const maxItems = CLASH_VOICE_DEFAULTS.maxHistoryTurnsPerTeammate * 2;
    while (hist.length > maxItems) hist.shift();
  }

  getSnapshot() {
    const allyMap = new Map();
    for (const actor of this.game?.actors || []) {
      if (actor?.team === 0 && actor.teammateId) allyMap.set(actor.teammateId, actor);
    }

    return {
      active: this.active,
      voiceEnabled: this.voiceEnabled,
      muted: this.muted,
      connectionState: this.connectionState,
      statusMessage: this.statusMessage,
      playerSpeechActive: this.playerSpeechActive,
      micLevel: this.micLevel,
      voiceVolume: this.voiceVolume,
      speakingTeammateId: this.speakingTeammateId,
      lastTranscript: this.lastTranscript,
      lastCaption: this.lastCaption,
      teammates: this.teammates.map((tm) => {
        const bot = allyMap.get(tm.id);
        return {
          id: tm.id,
          name: tm.name,
          voiceName: tm.voiceName,
          alive: bot ? !!bot.alive : true,
          hp: bot ? Math.round(bot.health || 0) : 200,
          order: bot?.alive ? (bot?.squadOrder?.action || '') : '',
          speaking: this.speakingTeammateId === tm.id,
          thinking: this.thinkingTeammateIds.has(tm.id),
        };
      }),
    };
  }
}
