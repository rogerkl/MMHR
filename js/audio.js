/**
 * Preview player for MMT-8 parts/songs and HR-16 patterns/songs.
 * Supports:
 * - Built-in Web Audio API synthesizer
 * - Web MIDI Out to the assigned MIDI output interface (all MMT-8 notes/CC/PC/AT/bend & HR-16 drum notes)
 * - Live song-step tracking with instant prev/next/jump step navigation and clean note cutoff
 */

import { MMT8_PPQN } from "./mmt8.js";
import { HR16_DEFAULT_NOTES, HR16_PPQN } from "./hr16.js";

function midiNoteToFreq(note) {
  return 440 * Math.pow(2, (note - 69) / 12);
}

/**
 * Extract the 16 drum MIDI notes from an HR-16 header (0xCC..0xDB),
 * falling back to General MIDI defaults if all 16 bytes are identical (unset).
 */
export function getHr16MidiNotes(header) {
  if (!header || header.length < 0xdc) return HR16_DEFAULT_NOTES;
  const first = header[0xcc];
  let allSame = true;
  for (let i = 1; i < 16; i++) {
    if (header[0xcc + i] !== first) {
      allSame = false;
      break;
    }
  }
  if (allSame) return HR16_DEFAULT_NOTES;
  return Array.from({ length: 16 }, (_, i) => header[0xcc + i] & 0x7f);
}

export class PreviewPlayer {
  constructor() {
    this.ctx = null;
    this.noiseBuf = null;
    this.sessionGain = null;
    this.trackGains = new Map(); // track 1..8 -> GainNode
    this.activeNodes = new Set();

    // Output mode: "audio" | "midi" | "both"
    this.outputMode = "audio";
    this.midiOutput = null;
    this._playedMidiNotes = new Set();     // every `${ch}:${note}` sent since last flush
    this._playedTrackNotes = new Map();    // track (1..8) -> Set<`${ch}:${note}`>
    this._trackLastSendMs = new Map();     // track (1..8) -> furthest future timestamp
    this._trackFlushTimers = new Map();    // track (1..8) -> timeoutId
    this._touchedMidiChannels = new Set(); // 0..15
    this._lastMidiSendMs = 0;              // furthest future timestamp passed to output.send()
    this._flushTimerId = null;

    this.liveTrackMask = 0xff; // live mute/unmute mask for MMT-8 part playback (bits 0..7 = T1..T8)

    this.timerId = null;
    this.playing = false;
    this.label = "";

    // Current timeline state (master clock in seconds from performance.now() / 1000)
    this.events = [];
    this.totalSec = 0;
    this.loop = false;
    this.segments = []; // Song step segments: { stepIdx, unitSlot, unitLabel, startSec, endSec }
    this.currentSegIdx = -1;
    this.loopStart = 0;
    this._floorSec = 0;
    this.nextIdx = 0;

    this.onStateChange = null; // (playing, label) => void
    this.onStepChange = null;  // (segmentOrNull) => void
    this.onTick = null;        // (fraction 0..1 or -1) => void
  }

  setOutputMode(mode) {
    if (mode !== "audio" && mode !== "midi" && mode !== "both") return;
    if (this.outputMode !== mode && this.playing) {
      this._flushMidiNotes();
      this._resetSessionGain();
    }
    this.outputMode = mode;
  }

  setMidiOutput(output) {
    if (this.midiOutput && this.midiOutput !== output) {
      this._flushMidiNotes();
    }
    this.midiOutput = output || null;
  }

  _useAudio() {
    return this.outputMode === "audio" || this.outputMode === "both";
  }

  _useMidi() {
    return (this.outputMode === "midi" || this.outputMode === "both") && Boolean(this.midiOutput);
  }

  _ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      const sr = this.ctx.sampleRate;
      this.noiseBuf = this.ctx.createBuffer(1, sr, sr);
      const data = this.noiseBuf.getChannelData(0);
      for (let i = 0; i < sr; i++) data[i] = Math.random() * 2 - 1;
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }

  _resetSessionGain() {
    if (this.sessionGain && this.ctx) {
      try {
        const now = this.ctx.currentTime;
        this.sessionGain.gain.cancelScheduledValues(now);
        this.sessionGain.gain.setValueAtTime(this.sessionGain.gain.value, now);
        this.sessionGain.gain.linearRampToValueAtTime(0, now + 0.015);
        const oldGain = this.sessionGain;
        setTimeout(() => {
          try { oldGain.disconnect(); } catch {}
        }, 30);
      } catch {}
    }
    for (const node of this.activeNodes) {
      try { node.stop(); } catch {}
    }
    this.activeNodes.clear();

    this.trackGains.clear();
    if (this.ctx && this._useAudio()) {
      this.sessionGain = this.ctx.createGain();
      this.sessionGain.gain.value = 1;
      this.sessionGain.connect(this.ctx.destination);
      for (let t = 1; t <= 8; t++) {
        const g = this.ctx.createGain();
        g.gain.value = (this.liveTrackMask >> (t - 1)) & 1 ? 1 : 0;
        g.connect(this.sessionGain);
        this.trackGains.set(t, g);
      }
    } else {
      this.sessionGain = null;
    }
  }

  _trackNode(node) {
    this.activeNodes.add(node);
    node.onended = () => this.activeNodes.delete(node);
  }

  _sendMidi(bytes, timestampMs, track = 0) {
    if (!this.midiOutput) return;
    try {
      this.midiOutput.send(bytes, timestampMs);
      if (timestampMs && timestampMs > this._lastMidiSendMs) {
        this._lastMidiSendMs = timestampMs;
      }
      if (track >= 1 && track <= 8 && timestampMs) {
        const prev = this._trackLastSendMs.get(track) || 0;
        if (timestampMs > prev) this._trackLastSendMs.set(track, timestampMs);
      }
      const status = bytes[0] & 0xf0;
      const ch = bytes[0] & 0x0f;
      if (status === 0x90 && bytes[2] > 0) {
        const key = `${ch}:${bytes[1]}`;
        this._playedMidiNotes.add(key);
        this._touchedMidiChannels.add(ch);
        if (track >= 1 && track <= 8) {
          let set = this._playedTrackNotes.get(track);
          if (!set) {
            set = new Set();
            this._playedTrackNotes.set(track, set);
          }
          set.add(key);
        }
      } else if (status >= 0x80 && status < 0xf0) {
        this._touchedMidiChannels.add(ch);
      }
    } catch {
      // Ignore transient port errors during playback
    }
  }

  _cancelFlushTimer() {
    if (this._flushTimerId !== null) {
      clearTimeout(this._flushTimerId);
      this._flushTimerId = null;
    }
    for (const id of this._trackFlushTimers.values()) clearTimeout(id);
    this._trackFlushTimers.clear();
  }

  _flushTrackMidiNotes(track) {
    const prevTimer = this._trackFlushTimers.get(track);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      this._trackFlushTimers.delete(track);
    }
    const out = this.midiOutput;
    const set = this._playedTrackNotes.get(track);
    const notes = set ? [...set] : [];
    const tailMs = (this._trackLastSendMs.get(track) || 0) - performance.now();
    this._playedTrackNotes.delete(track);
    this._trackLastSendMs.delete(track);

    if (!out || !notes.length) return;

    const sendOff = () => {
      try {
        for (const key of notes) {
          const [ch, note] = key.split(":").map(Number);
          out.send([0x80 | ch, note, 0]);
        }
      } catch {}
    };

    sendOff();
    if (tailMs > 0) {
      const id = setTimeout(() => {
        this._trackFlushTimers.delete(track);
        // Only run sweep if track is still muted (or playback stopped)
        if (!this.playing || !((this.liveTrackMask >> (track - 1)) & 1)) {
          sendOff();
        }
      }, Math.ceil(tailMs) + 20);
      this._trackFlushTimers.set(track, id);
    }
  }

  /**
   * Live-update the MMT-8 Track 1..8 mute mask while a part is playing.
   * Newly muted tracks are silenced immediately (Web Audio + MIDI Note Offs) without
   * interrupting the loop; unmuted tracks rejoin cleanly on their next events.
   */
  setTrackMask(mask) {
    const next = mask & 0xff;
    const prev = this.liveTrackMask;
    this.liveTrackMask = next;

    for (let t = 1; t <= 8; t++) {
      const bit = 1 << (t - 1);
      const isOn = Boolean(next & bit);
      const wasOn = Boolean(prev & bit);

      // Update Web Audio per-track gain smoothly
      const g = this.trackGains.get(t);
      if (g && this.ctx) {
        const now = this.ctx.currentTime;
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(g.gain.value, now);
        g.gain.linearRampToValueAtTime(isOn ? 1 : 0, now + 0.01);
      }

      if (wasOn && !isOn && this.playing) {
        this._flushTrackMidiNotes(t);
      } else if (!wasOn && isOn) {
        const pending = this._trackFlushTimers.get(t);
        if (pending !== undefined) {
          clearTimeout(pending);
          this._trackFlushTimers.delete(t);
        }
      }
    }
  }

  _flushMidiNotes({ scheduleTailSweep = true } = {}) {
    this._cancelFlushTimer();
    const out = this.midiOutput;
    const notes = [...this._playedMidiNotes];
    const channels = [...this._touchedMidiChannels];
    const tailMs = this._lastMidiSendMs - performance.now();

    this._playedMidiNotes.clear();
    this._playedTrackNotes.clear();
    this._trackLastSendMs.clear();
    this._touchedMidiChannels.clear();
    this._lastMidiSendMs = 0;

    if (!out || (!notes.length && !channels.length)) return;

    const sendAllOff = () => {
      try {
        for (const ch of channels) {
          out.send([0xb0 | ch, 64, 0]); // Sustain Pedal Off
        }
        for (const key of notes) {
          const [ch, note] = key.split(":").map(Number);
          out.send([0x80 | ch, note, 0]); // Explicit Note Off
        }
        for (const ch of channels) {
          out.send([0xb0 | ch, 123, 0]); // All Notes Off
        }
      } catch {
        // Ignore if port disconnected
      }
    };

    try {
      if (typeof out.clear === "function") {
        out.clear();
      }
    } catch {
      // Some browsers/drivers do not support clear()
    }
    sendAllOff();

    // Many Web MIDI backends (e.g. Chrome/Linux ALSA) ignore clear(), so any Note On
    // already queued within the lookahead window could fire after our immediate flush.
    // Run a second sweep right after the furthest queued timestamp to guarantee silence.
    if (scheduleTailSweep && tailMs > 0) {
      this._flushTimerId = setTimeout(() => {
        this._flushTimerId = null;
        if (!this.playing) sendAllOff();
      }, Math.ceil(tailMs) + 20);
    }
  }

  stop(silent = false) {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this._resetSessionGain();
    this._flushMidiNotes({ scheduleTailSweep: !silent });
    const was = this.playing;
    const hadStep = this.currentSegIdx !== -1;
    this.playing = false;
    this.label = "";
    this.events = [];
    this.segments = [];
    this.currentSegIdx = -1;
    if (!silent) {
      if (hadStep && this.onStepChange) this.onStepChange(null);
      if (was && this.onStateChange) this.onStateChange(false, "");
      if (this.onTick) this.onTick(-1);
    }
  }

  isPlayingSong() {
    return this.playing && this.segments.length > 0;
  }

  getCurrentStep() {
    if (!this.playing || this.currentSegIdx < 0 || this.currentSegIdx >= this.segments.length) {
      return null;
    }
    return {
      ...this.segments[this.currentSegIdx],
      segIdx: this.currentSegIdx,
      totalSegs: this.segments.length,
    };
  }

  /**
   * Jump playback to segment index `segIdx` (0..segments.length - 1).
   */
  seekToSegment(segIdx) {
    if (!this.playing || !this.segments.length) return false;
    const clamped = Math.max(0, Math.min(this.segments.length - 1, segIdx));
    const seg = this.segments[clamped];

    this._resetSessionGain();
    this._flushMidiNotes({ scheduleTailSweep: false });
    const nowSec = performance.now() / 1000;
    this.loopStart = nowSec + 0.03 - seg.startSec;
    this._floorSec = seg.startSec;

    let idx = 0;
    while (idx < this.events.length && this.events[idx].timeSec < seg.startSec - 0.0005) {
      idx++;
    }
    this.nextIdx = idx;

    this.currentSegIdx = clamped;
    if (this.onStepChange) this.onStepChange(this.getCurrentStep());
    this._schedule();
    return true;
  }

  seekToStep(stepIdx) {
    if (!this.playing || !this.segments.length) return false;
    let idx = this.segments.findIndex((s) => s.stepIdx >= stepIdx);
    if (idx === -1) idx = this.segments.length - 1;
    return this.seekToSegment(idx);
  }

  nextStep() {
    if (!this.isPlayingSong()) return false;
    const next = this.currentSegIdx + 1;
    if (next >= this.segments.length) return this.seekToSegment(0);
    return this.seekToSegment(next);
  }

  prevStep() {
    if (!this.isPlayingSong()) return false;
    const prev = Math.max(0, this.currentSegIdx - 1);
    return this.seekToSegment(prev);
  }

  /**
   * Synthesize a simple polyphonic note for MMT-8 Web Audio preview.
   */
  _playSynthNote(time, note, velocity, durSec, channel, track = 0) {
    const ctx = this.ctx;
    if (!ctx) return;
    const outDest = (track && this.trackGains.get(track)) || this.sessionGain || ctx.destination;
    if (channel === 9) {
      this._playGmDrum(time, note, velocity / 127, outDest);
      return;
    }

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();

    osc.type = channel % 3 === 0 ? "triangle" : channel % 3 === 1 ? "sawtooth" : "square";
    osc.frequency.setValueAtTime(midiNoteToFreq(note), time);

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(1800 + velocity * 25, time);

    const amp = Math.max(0.01, (velocity / 127) * 0.14);
    const d = Math.max(0.04, Math.min(durSec, 3.0));
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.linearRampToValueAtTime(amp, time + 0.008);
    gain.gain.exponentialRampToValueAtTime(amp * 0.55, time + Math.min(0.08, d));
    gain.gain.setValueAtTime(amp * 0.55, time + d);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + d + 0.06);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(outDest);
    this._trackNode(osc);
    osc.start(time);
    osc.stop(time + d + 0.08);
  }

  _playGmDrum(time, note, vel, destOverride = null) {
    if (note === 35 || note === 36) this._playHrDrum(time, 0, vel, 0, 0, destOverride);
    else if (note === 38 || note === 40 || note === 37) this._playHrDrum(time, 1, vel, 0, 0, destOverride);
    else if (note === 42 || note === 44) this._playHrDrum(time, 2, vel, 0, 0, destOverride);
    else if (note === 46) this._playHrDrum(time, 4, vel, 0, 0, destOverride);
    else if (note === 39) this._playHrDrum(time, 5, vel, 0, 0, destOverride);
    else if (note === 49 || note === 57) this._playHrDrum(time, 13, vel, 0, 0, destOverride);
    else if (note === 51 || note === 53) this._playHrDrum(time, 12, vel, 0, 0, destOverride);
    else if (note >= 41 && note <= 50) this._playHrDrum(time, 9, vel, 0, (note - 45) * 2, destOverride);
    else this._playHrDrum(time, 14, vel, 0, 0, destOverride);
  }

  _playHrDrum(time, drum, gainAmt, pan = 0, tune = 0, destOverride = null) {
    const ctx = this.ctx;
    if (!ctx) return;
    const outDest = destOverride || this.sessionGain || ctx.destination;
    const amp = Math.max(0.01, Math.min(1, gainAmt)) * 0.35;
    const pitchMult = Math.pow(2, (tune * 9) / (16 * 12));

    let dest = outDest;
    if (typeof ctx.createStereoPanner === "function" && pan !== 0) {
      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(Math.max(-1, Math.min(1, pan / 3)), time);
      panner.connect(outDest);
      dest = panner;
    }

    if (drum === 0) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(145 * pitchMult, time);
      osc.frequency.exponentialRampToValueAtTime(42 * pitchMult, time + 0.12);
      g.gain.setValueAtTime(amp * 1.25, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.24);
      osc.connect(g);
      g.connect(dest);
      this._trackNode(osc);
      osc.start(time);
      osc.stop(time + 0.25);
    } else if (drum === 1 || drum === 5) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime((drum === 5 ? 1400 : 2200) * pitchMult, time);
      bp.Q.setValueAtTime(drum === 5 ? 1.5 : 0.8, time);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(amp * 0.9, time);
      ng.gain.exponentialRampToValueAtTime(0.001, time + (drum === 5 ? 0.16 : 0.18));
      noise.connect(bp);
      bp.connect(ng);
      ng.connect(dest);
      this._trackNode(noise);
      noise.start(time);
      noise.stop(time + 0.2);

      if (drum === 1) {
        const osc = ctx.createOscillator();
        const og = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(190 * pitchMult, time);
        osc.frequency.exponentialRampToValueAtTime(110 * pitchMult, time + 0.08);
        og.gain.setValueAtTime(amp * 0.7, time);
        og.gain.exponentialRampToValueAtTime(0.001, time + 0.1);
        osc.connect(og);
        og.connect(dest);
        this._trackNode(osc);
        osc.start(time);
        osc.stop(time + 0.11);
      }
    } else if (drum === 2 || drum === 3 || drum === 4 || drum === 12 || drum === 13) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuf;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      const freq = drum === 13 ? 4000 : drum === 12 ? 5500 : 7500;
      hp.frequency.setValueAtTime(freq * Math.max(0.5, Math.min(1.8, pitchMult)), time);
      const dur = drum === 2 ? 0.05 : drum === 3 ? 0.14 : drum === 4 ? 0.34 : drum === 12 ? 0.45 : 0.8;
      const g = ctx.createGain();
      g.gain.setValueAtTime(amp * 0.55, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + dur);
      noise.connect(hp);
      hp.connect(g);
      g.connect(dest);
      this._trackNode(noise);
      noise.start(time);
      noise.stop(time + dur + 0.02);
    } else if (drum >= 8 && drum <= 11) {
      const baseFreqs = [220, 175, 135, 100];
      const f = baseFreqs[drum - 8] * pitchMult;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(f * 1.45, time);
      osc.frequency.exponentialRampToValueAtTime(f * 0.85, time + 0.16);
      g.gain.setValueAtTime(amp, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.24);
      osc.connect(g);
      g.connect(dest);
      this._trackNode(osc);
      osc.start(time);
      osc.stop(time + 0.26);
    } else {
      const baseFreqs = { 6: 620, 7: 880, 14: 440, 15: 310 };
      const f = (baseFreqs[drum] || 500) * pitchMult;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(f, time);
      osc.frequency.exponentialRampToValueAtTime(f * 0.72, time + 0.07);
      g.gain.setValueAtTime(amp * 0.75, time);
      g.gain.exponentialRampToValueAtTime(0.001, time + 0.11);
      osc.connect(g);
      g.connect(dest);
      this._trackNode(osc);
      osc.start(time);
      osc.stop(time + 0.12);
    }
  }

  _updateCurrentSegment(elapsedSec) {
    if (!this.segments.length) return;
    let found = this.segments.length - 1;
    for (let i = 0; i < this.segments.length; i++) {
      if (elapsedSec < this.segments[i].endSec - 0.001) {
        found = i;
        break;
      }
    }
    if (found !== this.currentSegIdx) {
      this.currentSegIdx = found;
      if (this.onStepChange) this.onStepChange(this.getCurrentStep());
    }
  }

  _schedule() {
    if (!this.playing) return;
    const nowMs = performance.now();
    const nowSec = nowMs / 1000;
    const audioNow = this.ctx ? this.ctx.currentTime : 0;
    const lookahead = 0.045;

    while (true) {
      if (this.nextIdx >= this.events.length) {
        if (!this.loop) {
          if (nowSec >= this.loopStart + this.totalSec + 0.08) {
            this.stop();
            return;
          }
          break;
        }
        this.loopStart += this.totalSec;
        this._floorSec = 0;
        this.nextIdx = 0;
        if (!this.events.length) break;
      }
      const ev = this.events[this.nextIdx];
      const whenSec = this.loopStart + ev.timeSec;
      if (whenSec > nowSec + lookahead) break;
      if (whenSec >= nowSec - 0.04) {
        const dt = Math.max(0, whenSec - nowSec);
        const trackEnabled = !ev.track || Boolean((this.liveTrackMask >> (ev.track - 1)) & 1);
        if (trackEnabled && ev.audio && this._useAudio()) {
          ev.audio(audioNow + dt);
        }
        if ((trackEnabled || ev.isNoteOff) && ev.midi && this._useMidi()) {
          this._sendMidi(ev.midi, nowMs + dt * 1000, ev.track || 0);
        }
      }
      this.nextIdx++;
    }

    if (this.playing) {
      const rawElapsed = Math.max(this._floorSec, nowSec - this.loopStart);
      const elapsed = this.loop ? rawElapsed % this.totalSec : Math.min(rawElapsed, this.totalSec);
      this._updateCurrentSegment(elapsed);
      if (this.onTick) this.onTick(elapsed / this.totalSec);
    }
  }

  _startTimeline(events, totalSec, label, { loop = true, segments = [], startStepIdx = 0, trackMask = 0xff } = {}) {
    this.stop(true);
    this.liveTrackMask = trackMask & 0xff;
    if (totalSec <= 0) {
      if (this.onStepChange) this.onStepChange(null);
      if (this.onStateChange) this.onStateChange(false, "");
      return;
    }

    if (this._useAudio()) {
      this._ensureCtx();
      this._resetSessionGain();
    }
    if (this._useMidi() && typeof this.midiOutput.open === "function") {
      this.midiOutput.open().catch(() => {});
    }

    // Sort by timeSec; place Note Offs (order 0) before Note Ons (order 1) at the same timestamp
    events.sort((a, b) => a.timeSec - b.timeSec || (a.order ?? 1) - (b.order ?? 1));

    this.events = events;
    this.totalSec = totalSec;
    this.loop = loop;
    this.segments = segments;
    this.currentSegIdx = -1;
    this.playing = true;
    this.label = label;

    let startSeg = 0;
    if (segments.length && startStepIdx > 0) {
      const idx = segments.findIndex((s) => s.stepIdx >= startStepIdx);
      startSeg = idx >= 0 ? idx : 0;
    }
    const startOffset = segments.length ? segments[startSeg].startSec : 0;
    this.loopStart = performance.now() / 1000 + 0.02 - startOffset;
    this._floorSec = startOffset;

    let nextIdx = 0;
    while (nextIdx < events.length && events[nextIdx].timeSec < startOffset - 0.0005) {
      nextIdx++;
    }
    this.nextIdx = nextIdx;

    if (this.onStateChange) this.onStateChange(true, label);
    if (segments.length) {
      this.currentSegIdx = startSeg;
      if (this.onStepChange) this.onStepChange(this.getCurrentStep());
    }

    this._schedule();
    this.timerId = setInterval(() => this._schedule(), 15);
  }

  _collectMmt8TrackEvents(part, trackMask, offsetSec, secPerTick, maxEndSec, out, { tagTrack = false } = {}) {
    for (let t = 1; t <= 8; t++) {
      if (!((trackMask >> (t - 1)) & 1)) continue;
      const force = part.channels[t];
      const trackTag = tagTrack ? t : 0;
      for (const ev of part.tracks[t] || []) {
        const ch = force >= 1 && force <= 16 ? force - 1 : ev.channel;
        const timeSec = offsetSec + ev.tick * secPerTick;
        if (ev.kind === "note") {
          const vel = ev.velocity || 80;
          const durSec = Math.max(ev.duration, 6) * secPerTick;
          const offSec = Math.min(maxEndSec - 0.005, timeSec + Math.max(ev.duration, 1) * secPerTick);
          out.push({
            timeSec,
            order: 1,
            track: trackTag,
            audio: (when) => this._playSynthNote(when, ev.note, vel, durSec, ch, trackTag),
            midi: [0x90 | ch, ev.note & 0x7f, Math.max(1, vel & 0x7f)],
          });
          out.push({
            timeSec: Math.max(timeSec + 0.005, offSec),
            order: 0,
            track: trackTag,
            isNoteOff: true,
            midi: [0x80 | ch, ev.note & 0x7f, 0],
          });
        } else if (ev.kind === "cc") {
          out.push({ timeSec, order: 1, track: trackTag, midi: [0xb0 | ch, ev.controller & 0x7f, ev.value & 0x7f] });
        } else if (ev.kind === "pc") {
          out.push({ timeSec, order: 1, track: trackTag, midi: [0xc0 | ch, ev.program & 0x7f] });
        } else if (ev.kind === "at") {
          out.push({ timeSec, order: 1, track: trackTag, midi: [0xd0 | ch, ev.value & 0x7f] });
        } else if (ev.kind === "bend") {
          out.push({ timeSec, order: 1, track: trackTag, midi: [0xe0 | ch, ev.lsb & 0x7f, ev.msb & 0x7f] });
        }
      }
    }
  }

  playMmt8Part(part, { tempo = 120, trackMask = 0xff, label = "Part" } = {}) {
    const secPerTick = 60 / (tempo * MMT8_PPQN);
    const totalSec = Math.max(1, part.beats) * (60 / tempo);
    const events = [];
    // Always collect all 8 tracks tagged by track number so tracks can be muted/unmuted live!
    this._collectMmt8TrackEvents(part, 0xff, 0, secPerTick, totalSec, events, { tagTrack: true });
    this._startTimeline(events, totalSec, label, { loop: true, trackMask });
  }

  playMmt8Song(song, parts, label = "Song", { startStepIdx = 0 } = {}) {
    const tempo = song.tempo >= 20 ? song.tempo : 120;
    const secPerTick = 60 / (tempo * MMT8_PPQN);
    const events = [];
    const segments = [];
    let offsetSec = 0;

    song.steps.forEach((step, stepIdx) => {
      const part = parts[step.part];
      if (!part) return;
      const durSec = part.beats * (60 / tempo);
      segments.push({
        stepIdx,
        unitSlot: step.part,
        unitLabel: part.name.trim() || `Part ${String(step.part).padStart(2, "0")}`,
        startSec: offsetSec,
        endSec: offsetSec + durSec,
        bpm: tempo,
      });
      this._collectMmt8TrackEvents(part, step.mask, offsetSec, secPerTick, offsetSec + durSec, events);
      offsetSec += durSec;
    });

    if (offsetSec > 0) {
      this._startTimeline(events, offsetSec, label, { loop: false, segments, startStepIdx });
    }
  }

  _collectHr16Hits(pattern, offsetSec, secPerTick, midiChannel, drumNotes, out) {
    const ch = midiChannel & 0x0f;
    for (const h of pattern.hits) {
      const k = pattern.kit[h.drum];
      const level = k ? k.level / 99 : 0.85;
      const dyn = (h.dynamics + 1) / 8;
      const pan = k ? k.pan : 0;
      const tune = k ? k.tune : 0;
      const note = (drumNotes[h.drum] ?? HR16_DEFAULT_NOTES[h.drum] ?? 36) & 0x7f;
      const midiVel = Math.max(1, Math.min(127, h.dynamics * 16 + 15));
      const timeSec = offsetSec + h.tick * secPerTick;

      out.push({
        timeSec,
        order: 1,
        audio: (when) => this._playHrDrum(when, h.drum, level * dyn, pan, tune),
        midi: [0x90 | ch, note, midiVel],
      });
      out.push({
        timeSec: timeSec + 0.03,
        order: 0,
        midi: [0x80 | ch, note, 0],
      });
    }
  }

  playHr16Pattern(pattern, { tempo = 120, label = "Pattern", midiChannel = 9, drumNotes = HR16_DEFAULT_NOTES } = {}) {
    const secPerTick = 60 / (tempo * HR16_PPQN);
    const totalSec = Math.max(1, pattern.beats) * (60 / tempo);
    const events = [];
    this._collectHr16Hits(pattern, 0, secPerTick, midiChannel, drumNotes, events);
    this._startTimeline(events, totalSec, label, { loop: true });
  }

  playHr16Song(
    song,
    patterns,
    { baseTempo = 120, label = "Song", startStepIdx = 0, midiChannel = 9, drumNotes = HR16_DEFAULT_NOTES } = {}
  ) {
    let bpm = baseTempo >= 20 ? baseTempo : 120;
    let offsetSec = 0;
    const events = [];
    const segments = [];

    song.steps.forEach((step, stepIdx) => {
      if (step.type === "tempo") {
        bpm = step.bpm;
        return;
      }
      const pat = patterns[step.pattern];
      if (!pat) return;
      const durSec = pat.beats * (60 / bpm);
      segments.push({
        stepIdx,
        unitSlot: step.pattern,
        unitLabel: pat.label || `Pattern ${String(step.pattern).padStart(2, "0")}`,
        startSec: offsetSec,
        endSec: offsetSec + durSec,
        bpm,
      });
      const secPerTick = 60 / (bpm * HR16_PPQN);
      this._collectHr16Hits(pat, offsetSec, secPerTick, midiChannel, drumNotes, events);
      offsetSec += durSec;
    });

    if (offsetSec > 0) {
      this._startTimeline(events, offsetSec, label, { loop: false, segments, startStepIdx });
    }
  }
}
