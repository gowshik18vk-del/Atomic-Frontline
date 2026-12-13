/**
 * Clash Squad Voice Client
 *
 * Handles:
 *  - Microphone capture on demand (only when voice comms are enabled in Clash Squad)
 *  - Off-render-loop audio processing (AudioWorklet with ScriptProcessor fallback)
 *  - Whole-utterance anti-aliased 16 kHz mono WAV encoding (avoids frame-boundary resampling clicks)
 *  - Clean direct RIFF/WAV + L16 PCM decoding (ignores C2PA/non-audio WAV chunks), DC removal,
 *    soft-knee peak limiting, and micro fade-in/out ramps to eliminate scratchy/clipped audio
 *  - Sample-accurate sequential & streamed non-overlapping Web Audio playback queue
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
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }
  const ratio = sourceRate / targetRate;
  const outLen = Math.max(1, Math.floor(floatSamples.length / ratio));
  const out = new Int16Array(outLen);
  const halfWin = Math.max(1, Math.floor(ratio * 0.5));

  for (let i = 0; i < outLen; i++) {
    let s = 0;
    if (ratio >= 1.5) {
      // Box/tent anti-alias averaging over the source window prevents aliasing crackle
      const center = i * ratio;
      const start = Math.max(0, Math.floor(center - halfWin));
      const end = Math.min(floatSamples.length - 1, Math.ceil(center + halfWin));
      let acc = 0;
      let count = 0;
      for (let j = start; j <= end; j++) {
        acc += floatSamples[j] || 0;
        count++;
      }
      s = count > 0 ? acc / count : 0;
    } else {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = floatSamples[idx] || 0;
      const b = floatSamples[Math.min(idx + 1, floatSamples.length - 1)] || 0;
      s = a + (b - a) * frac;
    }
    s = Math.max(-1, Math.min(1, s));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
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

/**
 * Directly parses a WAV/RIFF buffer into normalized mono Float32Array samples and sampleRate,
 * cleanly extracting the PCM `data` chunk and ignoring trailing metadata chunks (such as `C2PA`).
 * Returns null if the WAV uses a non-PCM codec (handled by AudioContext.decodeAudioData).
 */
export function decodeWavPcm16(bytes) {
  if (!bytes || bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off) => String.fromCharCode(
    bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]
  );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  let off = 12;
  while (off + 8 <= bytes.byteLength) {
    const id = tag(off);
    const sz = view.getUint32(off + 4, true);
    const payloadOff = off + 8;
    if (id === 'fmt ' && payloadOff + 16 <= bytes.byteLength) {
      audioFormat = view.getUint16(payloadOff, true);
      channels = Math.max(1, view.getUint16(payloadOff + 2, true));
      sampleRate = view.getUint32(payloadOff + 4, true) || 24000;
      bitsPerSample = view.getUint16(payloadOff + 14, true) || 16;
    } else if (id === 'data') {
      dataStart = payloadOff;
      dataSize = Math.min(sz, Math.max(0, bytes.byteLength - payloadOff));
      break;
    }
    off = payloadOff + sz + (sz % 2);
  }

  if (dataStart < 0 || dataSize < 2 || audioFormat !== 1 || bitsPerSample !== 16) {
    return null;
  }

  const pcmBytes = bytes.subarray(dataStart, dataStart + dataSize);
  return {
    samples: pcm16BytesToFloat32(pcmBytes, { channels, fadeInMs: 5, fadeOutMs: 8, sampleRate }),
    sampleRate,
  };
}

/**
 * Converts raw signed 16-bit little-endian PCM bytes to clean Float32 samples:
 * - removes DC offset
 * - soft-limits peaks above 0.90 to avoid digital clipping crackles
 * - applies optional micro cosine fade-in / fade-out to prevent edge pops
 */
export function pcm16BytesToFloat32(
  bytes,
  { channels = 1, sampleRate = 24000, fadeInMs = 0, fadeOutMs = 0 } = {}
) {
  const ch = Math.max(1, Number(channels) || 1);
  const frameBytes = 2 * ch;
  const frameCount = Math.floor((bytes?.byteLength || 0) / frameBytes);
  const out = new Float32Array(frameCount);
  if (!frameCount) return out;

  const view = new DataView(bytes.buffer, bytes.byteOffset, frameCount * frameBytes);
  let sum = 0;
  let peak = 0;

  for (let i = 0; i < frameCount; i++) {
    let val = 0;
    if (ch === 1) {
      const s = view.getInt16(i * 2, true);
      val = s < 0 ? s / 0x8000 : s / 0x7fff;
    } else {
      let acc = 0;
      for (let c = 0; c < ch; c++) {
        const s = view.getInt16((i * ch + c) * 2, true);
        acc += s < 0 ? s / 0x8000 : s / 0x7fff;
      }
      val = acc / ch;
    }
    out[i] = val;
    sum += val;
    const abs = Math.abs(val);
    if (abs > peak) peak = abs;
  }

  const dc = sum / frameCount;
  const maxAllowed = 0.90;
  const scale = peak > maxAllowed ? maxAllowed / peak : 1;
  for (let i = 0; i < frameCount; i++) {
    out[i] = (out[i] - dc) * scale;
  }

  const fadeInSamples = Math.min(frameCount >> 1, Math.round((fadeInMs / 1000) * sampleRate));
  for (let i = 0; i < fadeInSamples; i++) {
    const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeInSamples));
    out[i] *= g;
  }
  const fadeOutSamples = Math.min(frameCount >> 1, Math.round((fadeOutMs / 1000) * sampleRate));
  for (let i = 0; i < fadeOutSamples; i++) {
    const g = 0.5 * (1 - Math.cos((Math.PI * i) / fadeOutSamples));
    out[frameCount - 1 - i] *= g;
  }

  return out;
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
    this._captureRate = 48000;
    this._playbackCtx = null;
    this._voiceGain = null;
    this._voiceFilter = null;
    this._voiceLimiter = null;
    this._stream = null;
    this._sourceNode = null;
    this._workletNode = null;
    this._scriptNode = null;
    this._muteSink = null;
    this._workletUrl = null;

    // VAD state (stores raw Float32 blocks at capture rate so resampling happens once seamlessly)
    this._speaking = false;
    this._speechFloatChunks = [];
    this._speechSrcSamples = 0;
    this._preRollFloatChunks = [];
    this._preRollSrcSamples = 0;
    this._silenceMs = 0;
    this._voicedRun = 0;
    this._lastLevelUiAt = 0;

    // Sequential non-overlapping playback queue (supports single turn AND streamed audio chunks)
    this._queue = [];
    this._activeTurn = null;
    this._activeSources = new Set();
    this._streamCursorTime = 0;
    this._streamEndFallbackTimer = null;
  }

  async _ensurePlaybackContext() {
    if (!this._playbackCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('Web Audio API is not supported in this browser.');
      try {
        this._playbackCtx = new Ctx({ latencyHint: 'playback' });
      } catch {
        this._playbackCtx = new Ctx();
      }
      this._voiceGain = this._playbackCtx.createGain();
      this._voiceGain.gain.value = this.volume;

      // Gentle lowpass removes any ultrasonic resampling/codec hiss without dulling speech clarity
      this._voiceFilter = this._playbackCtx.createBiquadFilter();
      this._voiceFilter.type = 'lowpass';
      this._voiceFilter.frequency.value = 10500;
      this._voiceFilter.Q.value = 0.5;

      // Soft brick-wall safety limiter prevents harsh clipping or overlapping transient distortion
      this._voiceLimiter = this._playbackCtx.createDynamicsCompressor();
      this._voiceLimiter.threshold.value = -4;
      this._voiceLimiter.knee.value = 8;
      this._voiceLimiter.ratio.value = 8;
      this._voiceLimiter.attack.value = 0.002;
      this._voiceLimiter.release.value = 0.08;

      this._voiceGain
        .connect(this._voiceFilter)
        .connect(this._voiceLimiter)
        .connect(this._playbackCtx.destination);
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
    this._captureRate = captureCtx.sampleRate || 48000;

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
    this._speechFloatChunks = [];
    this._speechSrcSamples = 0;
    this._preRollFloatChunks = [];
    this._preRollSrcSamples = 0;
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

    const rate = sampleRate || this._captureRate || 48000;
    this._captureRate = rate;

    let sumSq = 0;
    for (let i = 0; i < floatSamples.length; i++) {
      const s = floatSamples[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, floatSamples.length));
    const frameMs = (floatSamples.length / Math.max(1, rate)) * 1000;

    const now = performance.now();
    if (now - this._lastLevelUiAt >= 66) {
      this._lastLevelUiAt = now;
      this.onMicLevel?.(Math.min(1, rms / 0.11));
    }

    // Copy frame because AudioWorklet reuses backing memory across blocks
    const blockCopy = new Float32Array(floatSamples);
    const isVoiced = rms >= CLASH_VOICE_DEFAULTS.micThreshold;

    if (!this._speaking) {
      this._preRollFloatChunks.push(blockCopy);
      this._preRollSrcSamples += blockCopy.length;
      const maxPreRollSrc = Math.floor((CLASH_VOICE_DEFAULTS.preRollMs / 1000) * rate);
      while (this._preRollSrcSamples > maxPreRollSrc && this._preRollFloatChunks.length > 1) {
        const dropped = this._preRollFloatChunks.shift();
        this._preRollSrcSamples -= dropped.length;
      }

      if (isVoiced) {
        this._voicedRun += 1;
        if (this._voicedRun >= 2 || frameMs >= 70) {
          this._speaking = true;
          this._speechFloatChunks = [...this._preRollFloatChunks];
          this._speechSrcSamples = this._preRollSrcSamples;
          this._preRollFloatChunks = [];
          this._preRollSrcSamples = 0;
          this._silenceMs = 0;
          this.onSpeechActive?.(true);
        }
      } else {
        this._voicedRun = 0;
      }
      return;
    }

    this._speechFloatChunks.push(blockCopy);
    this._speechSrcSamples += blockCopy.length;

    if (isVoiced) {
      this._silenceMs = 0;
    } else {
      this._silenceMs += frameMs;
    }

    const totalMs = (this._speechSrcSamples / rate) * 1000;
    if (this._silenceMs >= CLASH_VOICE_DEFAULTS.silenceHoldMs || totalMs >= CLASH_VOICE_DEFAULTS.maxSpeechMs) {
      this._finalizeUtterance();
    }
  }

  /** Allow manual flush if the user clicks mute or ends capture mid-sentence. */
  flushPendingSpeech() {
    if (this._speaking) this._finalizeUtterance();
  }

  _finalizeUtterance() {
    const chunks = this._speechFloatChunks;
    const totalSrcSamples = this._speechSrcSamples;
    const rate = this._captureRate || 48000;
    this._speaking = false;
    this._speechFloatChunks = [];
    this._speechSrcSamples = 0;
    this._silenceMs = 0;
    this._voicedRun = 0;
    this.onSpeechActive?.(false);

    const durationMs = (totalSrcSamples / rate) * 1000;
    if (durationMs < CLASH_VOICE_DEFAULTS.minSpeechMs) return;

    const mergedFloat = new Float32Array(totalSrcSamples);
    let offset = 0;
    for (const c of chunks) {
      mergedFloat.set(c, offset);
      offset += c.length;
    }

    const pcm16 = downsampleToInt16(mergedFloat, rate, TARGET_SAMPLE_RATE);
    const wavBuffer = encodeWavFromInt16(pcm16, TARGET_SAMPLE_RATE);
    const base64 = arrayBufferToBase64(wavBuffer);
    this.onUtterance?.({
      audioBase64: base64,
      audioMimeType: 'audio/wav',
      durationMs: Math.round(durationMs),
    });
  }

  /** Queue a complete single-turn audio payload (e.g. REST TTS response). */
  enqueueTurn(turn) {
    if (!turn) return;
    this._queue.push({ kind: 'full', turn });
    if (!this.isPlaying) {
      void this._playNext();
    }
  }

  /** Begin a streamed audio turn whose PCM chunks arrive incrementally. */
  beginStreamTurn(turn) {
    if (!turn) return null;
    const streamEntry = {
      kind: 'stream',
      turn: {
        ...turn,
        _oddByte: null,
        _receivedAudio: false,
        _firstChunk: true,
        _ended: false,
        _pendingDecodes: 0,
        _scheduleChain: Promise.resolve(),
      },
      chunks: [],
    };
    this._queue.push(streamEntry);
    if (!this.isPlaying) {
      void this._playNext();
    }
    return streamEntry.turn;
  }

  /** Push a streamed PCM16 chunk into a previously started turn. */
  pushStreamChunk(turnId, audioBase64, mimeType = 'audio/pcm;rate=24000', sampleRate = 24000) {
    if (!turnId || !audioBase64) return;
    const targetEntry =
      (this._activeTurn?.kind === 'stream' && this._activeTurn.turn.turnId === turnId && this._activeTurn) ||
      this._queue.find((e) => e.kind === 'stream' && e.turn.turnId === turnId);
    if (!targetEntry) return;

    targetEntry.turn._receivedAudio = true;
    const chunk = { audioBase64, mimeType, sampleRate };
    if (this._activeTurn === targetEntry && this.isPlaying) {
      this._enqueueSerializedChunk(targetEntry, chunk);
    } else {
      targetEntry.chunks.push(chunk);
    }
  }

  _enqueueSerializedChunk(entry, chunk) {
    const turn = entry.turn;
    turn._pendingDecodes += 1;
    turn._scheduleChain = turn._scheduleChain
      .then(() => this._scheduleStreamChunk(entry, chunk))
      .catch(() => {})
      .finally(() => {
        turn._pendingDecodes = Math.max(0, turn._pendingDecodes - 1);
        if (
          this._activeTurn === entry &&
          turn._ended &&
          turn._pendingDecodes === 0 &&
          this._activeSources.size === 0
        ) {
          this._completeActiveEntry(entry);
        }
      });
  }

  /** Mark a streamed turn as complete; waits for pending chunk decodes before finishing. */
  finishStreamTurn(turnId, fallbackText = '') {
    const targetEntry =
      (this._activeTurn?.kind === 'stream' && this._activeTurn.turn.turnId === turnId && this._activeTurn) ||
      this._queue.find((e) => e.kind === 'stream' && e.turn.turnId === turnId);
    if (!targetEntry) return;

    if (fallbackText && !targetEntry.turn.text) {
      targetEntry.turn.text = fallbackText;
    }
    targetEntry.turn._ended = true;

    if (this._activeTurn === targetEntry && this.isPlaying) {
      if (!targetEntry.turn._receivedAudio) {
        this._playFallbackSpeechOrPause(targetEntry.turn);
      } else if (targetEntry.turn._pendingDecodes === 0 && this._activeSources.size === 0) {
        this._completeActiveEntry(targetEntry);
      }
    }
  }

  stopPlayback() {
    this._queue.length = 0;
    if (this._streamEndFallbackTimer) {
      clearTimeout(this._streamEndFallbackTimer);
      this._streamEndFallbackTimer = null;
    }
    try { window.speechSynthesis?.cancel?.(); } catch {}
    for (const src of this._activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {}
    }
    this._activeSources.clear();
    const prev = this._activeTurn?.turn || null;
    this._activeTurn = null;
    this.isPlaying = false;
    if (prev) this.onSpeakEnd?.(prev);
  }

  _completeActiveEntry(entry) {
    if (this._activeTurn !== entry) return;
    if (this._streamEndFallbackTimer) {
      clearTimeout(this._streamEndFallbackTimer);
      this._streamEndFallbackTimer = null;
    }
    this._activeTurn = null;
    this.isPlaying = false;
    this.onSpeakEnd?.(entry.turn);
    void this._playNext();
  }

  _playFallbackSpeechOrPause(turn) {
    const entry = this._activeTurn;
    const text = String(turn?.text || '').trim();
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    if (text && synth && typeof window.SpeechSynthesisUtterance === 'function') {
      try {
        synth.cancel();
        const utt = new window.SpeechSynthesisUtterance(text);
        const pitchMap = { Zephyr: 1.12, Puck: 1.05, Charon: 0.94, Fenrir: 0.86 };
        utt.pitch = pitchMap[turn.voiceName] ?? 1.0;
        utt.rate = 1.08;
        utt.volume = this.volume;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          this._completeActiveEntry(entry);
        };
        utt.onend = done;
        utt.onerror = done;
        this._streamEndFallbackTimer = setTimeout(done, Math.max(1500, Math.min(4500, text.length * 65)));
        synth.speak(utt);
        return;
      } catch {
        // Ignore speechSynthesis errors and fall through to timer
      }
    }
    this._streamEndFallbackTimer = setTimeout(() => {
      this._completeActiveEntry(entry);
    }, 1200);
  }

  async _decodeTurnToBuffer(ctx, { audioBase64, mimeType, sampleRate, fadeIn = true, fadeOut = true, oddCarry = null }) {
    let rawBytes = base64ToUint8Array(audioBase64);
    const mime = String(mimeType || 'audio/L16;rate=24000').toLowerCase();

    if (mime.includes('l16') || mime.includes('pcm')) {
      if (oddCarry !== null) {
        const merged = new Uint8Array(rawBytes.length + 1);
        merged[0] = oddCarry;
        merged.set(rawBytes, 1);
        rawBytes = merged;
      }
      let nextOdd = null;
      if (rawBytes.byteLength % 2 === 1) {
        nextOdd = rawBytes[rawBytes.byteLength - 1];
        rawBytes = rawBytes.subarray(0, rawBytes.byteLength - 1);
      }
      const rate = Number(sampleRate) || 24000;
      const floats = pcm16BytesToFloat32(rawBytes, {
        channels: 1,
        sampleRate: rate,
        fadeInMs: fadeIn ? 4 : 0,
        fadeOutMs: fadeOut ? 6 : 0,
      });
      if (!floats.length) return { audioBuffer: null, nextOdd };
      const buf = ctx.createBuffer(1, floats.length, rate);
      buf.copyToChannel(floats, 0);
      return { audioBuffer: buf, nextOdd };
    }

    // Parse WAV/RIFF cleanly in JS to bypass decodeAudioData issues with C2PA metadata chunks
    const parsedWav = decodeWavPcm16(rawBytes);
    if (parsedWav && parsedWav.samples.length) {
      const buf = ctx.createBuffer(1, parsedWav.samples.length, parsedWav.sampleRate);
      buf.copyToChannel(parsedWav.samples, 0);
      return { audioBuffer: buf, nextOdd: null };
    }

    const copy = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
    const audioBuffer = await ctx.decodeAudioData(copy);
    return { audioBuffer, nextOdd: null };
  }

  async _scheduleStreamChunk(entry, chunk) {
    const turn = entry.turn;
    try {
      const ctx = await this._ensurePlaybackContext();
      if (this._activeTurn !== entry) return;

      const isFirst = !!turn._firstChunk;
      turn._firstChunk = false;
      const { audioBuffer, nextOdd } = await this._decodeTurnToBuffer(ctx, {
        audioBase64: chunk.audioBase64,
        mimeType: chunk.mimeType,
        sampleRate: chunk.sampleRate,
        fadeIn: isFirst,
        fadeOut: false,
        oddCarry: turn._oddByte,
      });
      turn._oddByte = nextOdd;
      if (this._playbackCtx.state === 'suspended' || this._playbackCtx.state === 'interrupted') {
        await this._playbackCtx.resume().catch(() => {});
      }
      if (!audioBuffer || this._activeTurn !== entry) return;

      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(this._voiceGain);
      this._activeSources.add(src);

      const startAt = Math.max(ctx.currentTime + 0.025, this._streamCursorTime || 0);
      this._streamCursorTime = startAt + audioBuffer.duration;

      src.onended = () => {
        this._activeSources.delete(src);
        try { src.disconnect(); } catch {}
        if (
          this._activeTurn === entry &&
          turn._ended &&
          turn._pendingDecodes === 0 &&
          this._activeSources.size === 0
        ) {
          this._completeActiveEntry(entry);
        }
      };
      src.start(startAt);
    } catch {
      // If a single streamed chunk fails decode, allow subsequent chunks or finish to complete
    }
  }

  async _playNext() {
    if (this.isPlaying || !this._queue.length) return;
    const entry = this._queue.shift();
    this._activeTurn = entry;
    this.isPlaying = true;
    this.onSpeakStart?.(entry.turn);

    if (entry.kind === 'stream') {
      this._streamCursorTime = 0;
      const pending = entry.chunks.splice(0);
      if (pending.length) {
        for (const chunk of pending) {
          this._enqueueSerializedChunk(entry, chunk);
        }
      }
      if (entry.turn._ended) {
        if (!entry.turn._receivedAudio) {
          this._playFallbackSpeechOrPause(entry.turn);
        } else if (entry.turn._pendingDecodes === 0 && this._activeSources.size === 0) {
          this._completeActiveEntry(entry);
        }
      }
      return;
    }

    const turn = entry.turn;
    if (!turn.audioBase64) {
      this._playFallbackSpeechOrPause(turn);
      return;
    }

    try {
      const ctx = await this._ensurePlaybackContext();
      const { audioBuffer } = await this._decodeTurnToBuffer(ctx, {
        audioBase64: turn.audioBase64,
        mimeType: turn.mimeType,
        sampleRate: turn.sampleRate,
        fadeIn: true,
        fadeOut: true,
      });

      if (!audioBuffer || this._activeTurn !== entry) {
        if (this._activeTurn === entry) this._completeActiveEntry(entry);
        return;
      }

      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(this._voiceGain);
      this._activeSources.add(src);

      src.onended = () => {
        this._activeSources.delete(src);
        try { src.disconnect(); } catch {}
        this._completeActiveEntry(entry);
      };
      src.start();
    } catch {
      this._playFallbackSpeechOrPause(turn);
    }
  }

  destroy() {
    this.stopMic();
    this.stopPlayback();
    if (this._voiceGain) {
      try { this._voiceGain.disconnect(); } catch {}
      this._voiceGain = null;
    }
    if (this._voiceFilter) {
      try { this._voiceFilter.disconnect(); } catch {}
      this._voiceFilter = null;
    }
    if (this._voiceLimiter) {
      try { this._voiceLimiter.disconnect(); } catch {}
      this._voiceLimiter = null;
    }
    if (this._playbackCtx) {
      try { this._playbackCtx.close(); } catch {}
      this._playbackCtx = null;
    }
  }
}
