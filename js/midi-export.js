/**
 * Standard MIDI File (SMF Format 1, 96 PPQN) exporter for Alesis MMT-8 parts
 * and Alesis HR-16 / HR-16:B patterns, with optional MIDI channel and drum filtering.
 */

import { MMT8_PPQN } from "./mmt8.js";
import { HR16_DEFAULT_NOTES, HR16_PPQN } from "./hr16.js";
import { formatSlot } from "./sysex.js";

// General MIDI drum note closest to each of the 49 HR-16 voices (0 = tom, assigned by tuning)
const HR16_VOICE_GM = [
  36, 36, 36, 36, 36, 36, 35, 36, 36, 36, // 00-09 kicks
  38, 38, 38, 40, 40, 38, 37, 38,         // 10-17 snares
  0, 0, 0, 0, 0,                           // 18-22 toms (mapped by tuning)
  42, 42, 46, 46, 44,                      // 23-27 hi-hats
  51, 53, 49,                              // 28-30 ride, bell, crash
  65, 62, 64,                              // 31-33 timbale, congas
  76, 77, 75, 69, 70, 70, 82, 67, 56, 56,  // 34-43 blocks, claves, shaker, cowbells
  81, 54, 39, 39, 31,                      // 44-48 triangle, tamb, claps, snap, sticks
];

// General MIDI drum note closest to each of the 49 HR-16:B voices
const HR16B_VOICE_GM = [
  36, 36, 36, 36, 36, 35, 36,             // 00-06 kicks
  38, 38, 38, 38, 40, 40, 38, 38, 40, 40, // 07-16 snares
  37, 37,                                  // 17-18 sidesticks
  42, 46, 46, 42, 46,                      // 19-23 hi-hats
  0, 0, 0,                                 // 24-26 toms (mapped by tuning)
  49, 51,                                  // 27-28 crash, ride
  62, 64, 60, 69, 69, 54, 39,              // 29-35 congas, bongo, cabasa, tamb, claps
  67, 76, 77, 75, 82, 31, 76, 56, 56, 55,  // 36-45 percussion & fx
  76, 76, 76,                              // 46-48 jam blocks
];

const TOM_GM_NOTES = [50, 48, 47, 45, 43, 41];

/**
 * Encode an unsigned integer as a MIDI Variable-Length Quantity (VLQ).
 */
export function encodeVlq(value) {
  let v = Math.max(0, Math.floor(value));
  const out = [v & 0x7f];
  while (v > 0x7f) {
    v >>= 7;
    out.unshift(0x80 | (v & 0x7f));
  }
  return out;
}

function asciiBytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    out.push(c >= 0x20 && c < 0x7f ? c : 0x3f);
  }
  return out;
}

function be32(v) {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function be24(v) {
  return [(v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function be16(v) {
  return [(v >>> 8) & 0xff, v & 0xff];
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function safeFilename(str) {
  return (str || "")
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Build a single `MTrk` chunk from a track name, an array of `{ tick, order, bytes }`,
 * and an end-of-track tick.
 */
export function buildMtrk(name, msgs, endTick) {
  const sorted = [...msgs].sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body = [];

  if (name) {
    const nb = asciiBytes(name);
    body.push(0x00, 0xff, 0x03, ...encodeVlq(nb.length), ...nb);
  }

  let lastTick = 0;
  for (const m of sorted) {
    const t = Math.max(lastTick, Math.floor(m.tick));
    body.push(...encodeVlq(t - lastTick), ...m.bytes);
    lastTick = t;
  }

  const tail = Math.max(0, Math.floor(endTick) - lastTick);
  body.push(...encodeVlq(tail), 0xff, 0x2f, 0x00);

  return Uint8Array.from([
    0x4d, 0x54, 0x72, 0x6b, // "MTrk"
    ...be32(body.length),
    ...body,
  ]);
}

/**
 * Assemble a Format 1 Standard MIDI File (`MThd` + `MTrk` chunks).
 */
export function buildSmf(tracks, ppqn = 96) {
  const header = Uint8Array.from([
    0x4d, 0x54, 0x68, 0x64, // "MThd"
    ...be32(6),
    ...be16(1),             // Format 1
    ...be16(tracks.length),
    ...be16(ppqn),
  ]);
  return concatBytes([header, ...tracks]);
}

/**
 * Inspect an MMT-8 part to report per-channel event/note counts (effective MIDI channels 1..16)
 * and SysEx count, optionally constrained by `trackMask`.
 */
export function analyzeMmt8PartChannels(part, trackMask = 0xff) {
  const byChannel = new Map(); // channel (1..16) -> { notes, events, tracks: Set }
  let sysexCount = 0;

  for (let t = 1; t <= 8; t++) {
    if (!((trackMask >> (t - 1)) & 1)) continue;
    const force = part.channels[t];
    for (const ev of part.tracks[t] || []) {
      if (ev.kind === "syx") {
        sysexCount++;
        continue;
      }
      const ch = force >= 1 && force <= 16 ? force : ev.channel + 1;
      let entry = byChannel.get(ch);
      if (!entry) {
        entry = { channel: ch, notes: 0, events: 0, tracks: new Set() };
        byChannel.set(ch, entry);
      }
      entry.events++;
      if (ev.kind === "note") entry.notes++;
      entry.tracks.add(t);
    }
  }

  const channels = [...byChannel.values()].sort((a, b) => a.channel - b.channel);
  return { channels, sysexCount };
}

/**
 * Export an Alesis MMT-8 Part to a Format 1 Standard MIDI File (.mid).
 *
 * @param {object} part - Parsed MMT-8 part
 * @param {object} [opts]
 * @param {number} [opts.slot=0] - Part slot number 0..99 (for default filename/title)
 * @param {number} [opts.tempo=120] - Tempo in BPM
 * @param {Iterable<number>|null} [opts.channels=null] - Optional 1-based MIDI channels (1..16) to include; null = all
 * @param {number} [opts.trackMask=0xff] - Bitmask of MMT-8 tracks 1..8 to include
 * @param {boolean} [opts.includeSysEx=true] - Include embedded SysEx events
 */
export function exportMmt8PartMidi(
  part,
  { slot = 0, tempo = 120, channels = null, trackMask = 0xff, includeSysEx = true } = {}
) {
  const bpm = Math.max(20, Math.min(250, Math.round(tempo || 120)));
  const usPerBeat = Math.round(60000000 / bpm);
  const endTick = Math.max(1, part.beats) * MMT8_PPQN;
  const chanFilter = channels !== null && channels !== undefined ? new Set(channels) : null;

  const trimmedName = (part.name || "").trim();
  const title = trimmedName && trimmedName !== "NO PART NAME" ? trimmedName : `Part ${formatSlot(slot)}`;

  const metaMsgs = [
    { tick: 0, order: 0, bytes: [0xff, 0x51, 0x03, ...be24(usPerBeat)] },
    { tick: 0, order: 0, bytes: [0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08] },
  ];
  const chunks = [buildMtrk(title, metaMsgs, endTick)];

  let noteCount = 0;
  let eventCount = 0;
  let trackCount = 0;

  for (let t = 1; t <= 8; t++) {
    if (!((trackMask >> (t - 1)) & 1)) continue;
    const force = part.channels[t];
    const msgs = [];

    for (const ev of part.tracks[t] || []) {
      if (ev.kind === "syx") {
        if (!includeSysEx) continue;
        const payload = [...ev.bytes, 0xf7];
        msgs.push({ tick: ev.tick, order: 1, bytes: [0xf0, ...encodeVlq(payload.length), ...payload] });
        eventCount++;
        continue;
      }

      const effChan1 = force >= 1 && force <= 16 ? force : ev.channel + 1;
      if (chanFilter && !chanFilter.has(effChan1)) continue;
      const ch = (effChan1 - 1) & 0x0f;

      if (ev.kind === "note") {
        const vel = Math.max(1, (ev.velocity || 1) & 0x7f);
        const dur = Math.max(1, ev.duration || 1);
        msgs.push({ tick: ev.tick, order: 1, bytes: [0x90 | ch, ev.note & 0x7f, vel] });
        msgs.push({ tick: ev.tick + dur, order: 0, bytes: [0x80 | ch, ev.note & 0x7f, 0] });
        noteCount++;
        eventCount++;
      } else if (ev.kind === "cc") {
        msgs.push({ tick: ev.tick, order: 1, bytes: [0xb0 | ch, ev.controller & 0x7f, ev.value & 0x7f] });
        eventCount++;
      } else if (ev.kind === "pc") {
        msgs.push({ tick: ev.tick, order: 1, bytes: [0xc0 | ch, ev.program & 0x7f] });
        eventCount++;
      } else if (ev.kind === "at") {
        msgs.push({ tick: ev.tick, order: 1, bytes: [0xd0 | ch, ev.value & 0x7f] });
        eventCount++;
      } else if (ev.kind === "bend") {
        msgs.push({ tick: ev.tick, order: 1, bytes: [0xe0 | ch, ev.lsb & 0x7f, ev.msb & 0x7f] });
        eventCount++;
      }
    }

    if (msgs.length > 0) {
      chunks.push(buildMtrk(`Track ${t}`, msgs, endTick));
      trackCount++;
    }
  }

  // Always include at least one empty note track so DAWs recognize it cleanly as Format 1
  if (trackCount === 0) {
    chunks.push(buildMtrk("Track 1", [], endTick));
  }

  const safeName = trimmedName && trimmedName !== "NO PART NAME" ? safeFilename(trimmedName) : "";
  const chSuffix =
    chanFilter && chanFilter.size > 0 && chanFilter.size < 16
      ? `_ch${[...chanFilter].sort((a, b) => a - b).join("-")}`
      : "";
  const filename = `part_${formatSlot(slot)}${safeName ? `_${safeName}` : ""}${chSuffix}.mid`;

  return {
    bytes: buildSmf(chunks, MMT8_PPQN),
    filename,
    noteCount,
    eventCount,
    trackCount,
  };
}

/**
 * Compute General MIDI drum note numbers for each of the 16 pads of an HR-16 / HR-16:B pattern
 * based on each pad's assigned voice (mapping toms highest-to-lowest by tuning).
 */
export function hr16GmNotesForPattern(pattern, isB = false) {
  const table = isB ? HR16B_VOICE_GM : HR16_VOICE_GM;
  const notes = pattern.kit.map((k) => (k.voice < table.length ? table[k.voice] : 0));

  // Assign tom GM notes sorted from highest-pitched to lowest-pitched
  const tomKeys = [];
  const seen = new Set();
  for (const d of pattern.usedDrums) {
    if (notes[d] !== 0) continue;
    const k = pattern.kit[d];
    const key = `${-k.tune}:${k.voice}`;
    if (!seen.has(key)) {
      seen.add(key);
      tomKeys.push({ tune: k.tune, voice: k.voice, key });
    }
  }
  tomKeys.sort((a, b) => b.tune - a.tune || a.voice - b.voice);

  return notes.map((n, d) => {
    if (n !== 0) return n;
    const k = pattern.kit[d];
    const idx = tomKeys.findIndex((t) => t.key === `${-k.tune}:${k.voice}`);
    return idx >= 0 ? TOM_GM_NOTES[Math.min(idx, TOM_GM_NOTES.length - 1)] : 45;
  });
}

/**
 * Export an Alesis HR-16 / HR-16:B Pattern to a Format 1 Standard MIDI File (.mid).
 *
 * @param {object} pattern - Parsed HR-16 pattern
 * @param {object} [opts]
 * @param {number} [opts.slot=0] - Pattern slot number 0..99
 * @param {number} [opts.tempo=120] - Tempo in BPM
 * @param {number} [opts.channel=10] - 1-based output MIDI channel (1..16)
 * @param {number[]} [opts.drumNotes=HR16_DEFAULT_NOTES] - 16 MIDI note numbers for pads 0..15
 * @param {Iterable<number>|null} [opts.selectedDrums=null] - Optional set of pad indices (0..15) to include; null = all
 */
export function exportHr16PatternMidi(
  pattern,
  {
    slot = 0,
    tempo = 120,
    channel = 10,
    drumNotes = HR16_DEFAULT_NOTES,
    selectedDrums = null,
  } = {}
) {
  const bpm = Math.max(20, Math.min(250, Math.round(tempo || 120)));
  const usPerBeat = Math.round(60000000 / bpm);
  const endTick = Math.max(1, pattern.beats) * HR16_PPQN;
  const ch = (Math.max(1, Math.min(16, Math.round(channel || 10))) - 1) & 0x0f;
  const drumFilter = selectedDrums !== null && selectedDrums !== undefined ? new Set(selectedDrums) : null;

  const label = (pattern.label || "").trim();
  const title = label || `Pattern ${formatSlot(slot)}`;

  const metaMsgs = [
    { tick: 0, order: 0, bytes: [0xff, 0x51, 0x03, ...be24(usPerBeat)] },
    { tick: 0, order: 0, bytes: [0xff, 0x58, 0x04, 0x04, 0x02, 0x18, 0x08] },
  ];

  const msgs = [];
  let noteCount = 0;
  for (const h of pattern.hits) {
    if (drumFilter && !drumFilter.has(h.drum)) continue;
    const note = (drumNotes[h.drum] ?? HR16_DEFAULT_NOTES[h.drum] ?? 36) & 0x7f;
    const vel = Math.max(1, Math.min(127, h.dynamics * 16 + 15));
    msgs.push({ tick: h.tick, order: 1, bytes: [0x90 | ch, note, vel] });
    msgs.push({ tick: h.tick + 6, order: 0, bytes: [0x80 | ch, note, 0] });
    noteCount++;
  }

  const chunks = [
    buildMtrk(title, metaMsgs, endTick),
    buildMtrk("Drums", msgs, endTick),
  ];

  const safeName = label ? safeFilename(label) : "";
  const filename = `pattern_${formatSlot(slot)}${safeName ? `_${safeName}` : ""}_ch${ch + 1}.mid`;

  return {
    bytes: buildSmf(chunks, HR16_PPQN),
    filename,
    noteCount,
    eventCount: noteCount,
    trackCount: 1,
  };
}
