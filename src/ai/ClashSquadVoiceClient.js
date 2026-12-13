/**
 * Clash Squad Voice Client
 *
 * Handles:
 *  - Microphone capture on demand (only when voice comms are enabled in Clash Squad)
 *  - Off-render-loop audio processing (AudioWorklet with ScriptProcessor fallback)
 *  - Energy-based Voice Activity Detection (VAD) with pre-roll buffer and echo gating
 *  - Compact 16 kHz mono WAV encoding
 *  - Non-overlapping sequential 24 kHz PCM / audio playback queue with dedicated voice gain
 */

import { CLASH_VOICE_DEFAULTS } from '../config/clashAiSquad.js';

const TARGET_SAMPLE_RATE = 16000;

const WORKLET_CODE = `
class ClashMicWorklet extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs && inputs[0];
    if (input && input[0] && input[0].length) {
      this.port.postMessage(input[0]);
    }
    return true;
  }
}
registerProcessor('clash-mic-worklet', ClashMicWorklet);
`;

export function downsampleToInt16(floatSamples, sourceRate, targetRate = TARGET_SAMPLE_RATE) {
  if (!floatSamples || !floatSamples.length) return new Int16Array(0);
  if (sourceRate === targetRate) {
    const out = new Int16Array(floatSamples.length);
    for (let i = 0; i < floatSamples.length; i++) {
      const s = Math.max(-1, Math.min(1, floatSamples[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = sourceRate / targetRate;
  const outLen = Math.max(1, Math.floor(floatSamples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = floatSamples[idx] || 0;
    const b = floatSamples[Math.min(idx + 1, floatSamples.length - 1)] || 0;
    const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export function encodeWavFromInt16(int16Samples, sampleRate = TARGET_SAMPLE_RATE) {
  const byteLength = int16Samples.length * 2;
  const buffer = new ArrayBuffer(44 + byteLength);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, byteLength, true);

  const bytes = new Uint8Array(buffer, 44);
  bytes.set(new Uint8Array(int16Samples.buffer, int16Samples.byteOffset, byteLength));
  return buffer;
}

export function arrayBufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

export function base64ToUint8Array(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export class ClashSquadVoiceClient {
  constructor(options = {}) {
    this.volume = Number.isFinite(Number(options.volume))
      ? Math.max(0, Math.min(1, Number(options.volume)))
      : CLASH_VOICE_DEFAULTS.defaultVolume;

    this.onUtterance = options.onUtterance || null;
    this.onMicLevel = options.onMicLevel || null;
    this.onSpeakStart = options.onSpeakStart || null;
    this.onSpeakEnd = options.onSpeakEnd || null;
    this.onSpeechActive = options.onSpeechActive || null;

    this.micEnabled = false;
    this.muted = false;
    this.isPlaying = false;

    this._captureCtx = null;
    this._playbackCtx = null;
    this._voiceGain = null;
    this._stream = null;
    this._sourceNode = null;
    this._workletNode = null;
    this._scriptNode = null;
    this._muteSink = null;
    this._workletUrl = null;

    // VAD state
    this._speaking = false;
    this._speechChunks = [];
    this._speechSamples = 0;
    this._preRoll = [];
    this._preRollSamples = 0;
    this._silenceMs = 0;
    this._voicedRun = 0;
    this._lastLevelUiAt = 0;

    // Sequential non-overlapping playback queue
    this._queue = [];
    this._activeSource = null;
    this._activeTurn = null;
  }

  async _ensurePlaybackContext() {
    if (!this._playbackCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('Web Audio API is not supported in this browser.');
      this._playbackCtx = new Ctx();
      this._voiceGain = this._playbackCtx.createGain();
      this._voiceGain.gain.value = this.volume;
      this._voiceGain.connect(this._playbackCtx.destination);
    }
    if (this._playbackCtx.state === 'suspended' || this._playbackCtx.state === 'interrupted') {
      await this._playbackCtx.resume().catch(() => {});
    }
    return this._playbackCtx;
  }

  setVolume(vol) {
    const v = Math.max(0, Math.min(1, Number(vol)));
    if (!Number.isFinite(v)) return;
    this.volume = v;
    if (this._voiceGain && this._playbackCtx) {
      this._voiceGain.gain.setTargetAtTime(v, this._playbackCtx.currentTime, 0.02);
    }
  }

  setMuted(muted) {
    this.muted = !!muted;
    if (this._stream) {
      for (const track of this._stream.getAudioTracks()) {
        track.enabled = !this.muted;
      }
    }
    if (this.muted) {
      this._abortCurrentSpeechCapture();
      this.onMicLevel?.(0);
    }
  }

  async startMic() {
    if (this.micEnabled && this._stream) {
      if (this._captureCtx?.state === 'suspended') {
        await this._captureCtx.resume().catch(() => {});
      }
      return true;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access is not supported in this browser.');
    }

    await this._ensurePlaybackContext();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    this._stream = stream;
    for (const track of this._stream.getAudioTracks()) {
      track.enabled = !this.muted;
    }

    const Ctx = window.AudioContext || window.webkitAudioContext;
    const captureCtx = new Ctx();
    if (captureCtx.state === 'suspended') {
      await captureCtx.resume().catch(() => {});
    }
    this._captureCtx = captureCtx;

    const source = captureCtx.createMediaStreamSource(stream);
    this._sourceNode = source;

    const muteSink = captureCtx.createGain();
    muteSink.gain.value = 0;
    muteSink.connect(captureCtx.destination);
    this._muteSink = muteSink;

    let attachedWorklet = false;
    if (captureCtx.audioWorklet && typeof window.AudioWorkletNode === 'function') {
      try {
        const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
        this._workletUrl = URL.createObjectURL(blob);
        await captureCtx.audioWorklet.addModule(this._workletUrl);
        const node = new window.AudioWorkletNode(captureCtx, 'clash-mic-worklet');
        node.port.onmessage = (ev) => {
          if (ev.data) this._processAudioFrame(ev.data, captureCtx.sampleRate);
        };
        source.connect(node);
        node.connect(muteSink);
        this._workletNode = node;
        attachedWorklet = true;
      } catch {
        attachedWorklet = false;
      }
    }

    if (!attachedWorklet) {
      const processor = captureCtx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (ev) => {
        const buf = ev.inputBuffer?.getChannelData?.(0);
        if (buf) this._processAudioFrame(new Float32Array(buf), captureCtx.sampleRate);
      };
      source.connect(processor);
      processor.connect(muteSink);
      this._scriptNode = processor;
    }

    this.micEnabled = true;
    return true;
  }

  stopMic() {
    this.micEnabled = false;
    this._abortCurrentSpeechCapture();
    if (this._workletNode) {
      try { this._workletNode.port.onmessage = null; this._workletNode.disconnect(); } catch {}
      this._workletNode = null;
    }
    if (this._scriptNode) {
      try { this._scriptNode.onaudioprocess = null; this._scriptNode.disconnect(); } catch {}
      this._scriptNode = null;
    }
    if (this._sourceNode) {
      try { this._sourceNode.disconnect(); } catch {}
      this._sourceNode = null;
    }
    if (this._muteSink) {
      try { this._muteSink.disconnect(); } catch {}
      this._muteSink = null;
    }
    if (this._workletUrl) {
      try { URL.revokeObjectURL(this._workletUrl); } catch {}
      this._workletUrl = null;
    }
    if (this._stream) {
      for (const track of this._stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      this._stream = null;
    }
    if (this._captureCtx) {
      try { this._captureCtx.close(); } catch {}
      this._captureCtx = null;
    }
    this.onMicLevel?.(0);
  }

  _abortCurrentSpeechCapture() {
    if (this._speaking) {
      this._speaking = false;
      this.onSpeechActive?.(false);
    }
    this._speechChunks = [];
    this._speechSamples = 0;
    this._preRoll = [];
    this._preRollSamples = 0;
    this._silenceMs = 0;
    this._voicedRun = 0;
  }

  _processAudioFrame(floatSamples, sampleRate) {
    if (!this.micEnabled || this.muted) return;

    // Echo suppression: ignore speaker output while an AI teammate is actively talking.
    if (this.isPlaying) {
      this._abortCurrentSpeechCapture();
      this.onMicLevel?.(0);
      return;
    }

    let sumSq = 0;
    for (let i = 0; i < floatSamples.length; i++) {
      const s = floatSamples[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, floatSamples.length));
    const frameMs = (floatSamples.length / Math.max(1, sampleRate)) * 1000;

    const now = performance.now();
    if (now - this._lastLevelUiAt >= 66) {
      this._lastLevelUiAt = now;
      this.onMicLevel?.(Math.min(1, rms / 0.12));
    }

    const pcm16 = downsampleToInt16(floatSamples, sampleRate, TARGET_SAMPLE_RATE);
    if (!pcm16.length) return;

    const isVoiced = rms >= CLASH_VOICE_DEFAULTS.micThreshold;

    if (!this._speaking) {
      this._preRoll.push(pcm16);
      this._preRollSamples += pcm16.length;
      const maxPreRollSamples = Math.floor((CLASH_VOICE_DEFAULTS.preRollMs / 1000) * TARGET_SAMPLE_RATE);
      while (this._preRollSamples > maxPreRollSamples && this._preRoll.length > 1) {
        const dropped = this._preRoll.shift();
        this._preRollSamples -= dropped.length;
      }

      if (isVoiced) {
        this._voicedRun += 1;
        if (this._voicedRun >= 2 || frameMs >= 80) {
          this._speaking = true;
          this._speechChunks = [...this._preRoll];
          this._speechSamples = this._preRollSamples;
          this._preRoll = [];
          this._preRollSamples = 0;
          this._silenceMs = 0;
          this.onSpeechActive?.(true);
        }
      } else {
        this._voicedRun = 0;
      }
      return;
    }

    // Currently capturing speech
    this._speechChunks.push(pcm16);
    this._speechSamples += pcm16.length;

    if (isVoiced) {
      this._silenceMs = 0;
    } else {
      this._silenceMs += frameMs;
    }

    const totalMs = (this._speechSamples / TARGET_SAMPLE_RATE) * 1000;
    if (this._silenceMs >= CLASH_VOICE_DEFAULTS.silenceHoldMs || totalMs >= CLASH_VOICE_DEFAULTS.maxSpeechMs) {
      this._finalizeUtterance();
    }
  }

  /** Allow manual flush if the user clicks mute or ends capture mid-sentence. */
  flushPendingSpeech() {
    if (this._speaking) this._finalizeUtterance();
  }

  _finalizeUtterance() {
    const chunks = this._speechChunks;
    const totalSamples = this._speechSamples;
    this._speaking = false;
    this._speechChunks = [];
    this._speechSamples = 0;
    this._silenceMs = 0;
    this._voicedRun = 0;
    this.onSpeechActive?.(false);

    const durationMs = (totalSamples / TARGET_SAMPLE_RATE) * 1000;
    if (durationMs < CLASH_VOICE_DEFAULTS.minSpeechMs) return;

    const merged = new Int16Array(totalSamples);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    const wavBuffer = encodeWavFromInt16(merged, TARGET_SAMPLE_RATE);
    const base64 = arrayBufferToBase64(wavBuffer);
    this.onUtterance?.({
      audioBase64: base64,
      audioMimeType: 'audio/wav',
      durationMs: Math.round(durationMs),
    });
  }

  enqueueTurn(turn) {
    if (!turn) return;
    this._queue.push(turn);
    if (!this.isPlaying) {
      void this._playNext();
    }
  }

  stopPlayback() {
    this._queue.length = 0;
    if (this._activeSource) {
      try {
        this._activeSource.onended = null;
        this._activeSource.stop();
        this._activeSource.disconnect();
      } catch {}
      this._activeSource = null;
    }
    const prev = this._activeTurn;
    this._activeTurn = null;
    this.isPlaying = false;
    if (prev) this.onSpeakEnd?.(prev);
  }

  async _playNext() {
    if (this.isPlaying || !this._queue.length) return;
    const turn = this._queue.shift();
    this._activeTurn = turn;
    this.isPlaying = true;
    this.onSpeakStart?.(turn);

    if (!turn.audioBase64) {
      // No audio (e.g. TTS temporarily rate-limited): hold indicator briefly so text caption is readable.
      setTimeout(() => {
        if (this._activeTurn !== turn) return;
        this._activeTurn = null;
        this.isPlaying = false;
        this.onSpeakEnd?.(turn);
        void this._playNext();
      }, 1400);
      return;
    }

    try {
      const ctx = await this._ensurePlaybackContext();
      const rawBytes = base64ToUint8Array(turn.audioBase64);
      const mime = String(turn.mimeType || 'audio/L16;rate=24000').toLowerCase();

      let audioBuffer;
      if (mime.includes('l16') || mime.includes('pcm')) {
        const sampleRate = Number(turn.sampleRate) || 24000;
        const sampleCount = Math.floor(rawBytes.byteLength / 2);
        const pcmView = new DataView(rawBytes.buffer, rawBytes.byteOffset, sampleCount * 2);
        audioBuffer = ctx.createBuffer(1, sampleCount, sampleRate);
        const channel = audioBuffer.getChannelData(0);
        for (let i = 0; i < sampleCount; i++) {
          const val = pcmView.getInt16(i * 2, true);
          channel[i] = val < 0 ? val / 0x8000 : val / 0x7fff;
        }
      } else {
        const copy = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
        audioBuffer = await ctx.decodeAudioData(copy);
      }

      if (this._activeTurn !== turn) return;

      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(this._voiceGain);
      this._activeSource = src;

      src.onended = () => {
        if (this._activeSource === src) {
          this._activeSource = null;
        }
        try { src.disconnect(); } catch {}
        if (this._activeTurn === turn) {
          this._activeTurn = null;
          this.isPlaying = false;
          this.onSpeakEnd?.(turn);
          void this._playNext();
        }
      };
      src.start();
    } catch {
      if (this._activeTurn === turn) {
        this._activeTurn = null;
        this.isPlaying = false;
        this.onSpeakEnd?.(turn);
        void this._playNext();
      }
    }
  }

  destroy() {
    this.stopMic();
    this.stopPlayback();
    if (this._voiceGain) {
      try { this._voiceGain.disconnect(); } catch {}
      this._voiceGain = null;
    }
    if (this._playbackCtx) {
      try { this._playbackCtx.close(); } catch {}
      this._playbackCtx = null;
    }
  }
}
