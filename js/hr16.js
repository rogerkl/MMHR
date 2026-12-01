/**
 * Alesis HR-16 & HR-16:B SysEx memory dump parser, lossless editor & serializer.
 *
 * Memory layout (from RAM 0x8200 to 0xFF00, max 32,000 bytes):
 *   0x000..0x3FF : 1024-byte header (settings, MIDI notes, active kit, pointer tables)
 *     0x0C8      : MIDI channel (0..15)
 *     0x0CB..0DB : Click + 16 drum MIDI notes
 *     0x0E3      : Manual voice/tune/mix (0/1)
 *     0x0E7..0EB : Model/version (' ' = HR-16, 'B' = HR-16:B)
 *     0x0FE..0FF : 0x27, 0xB5
 *     0x200..2C7 : Pattern 00..99 big-endian RAM pointers (+0x8200), 0x0000 = empty
 *     0x2CD..2CE : Free memory start address (little-endian, +0x8200)
 *     0x2D1..2D2 : Free memory byte count (little-endian, 0xFF00 - free)
 *     0x2D5      : Swing (0..24)
 *     0x2D8      : Tempo (20..255)
 *     0x2D9..2DA : Quantize clocks & index (0..9)
 *     0x302..3C9 : Song 00..99 big-endian RAM pointers (+0x8200), 0x0000 = empty
 *   0x400..      : Patterns 00..99 then Songs 00..99 (Song 99 MUST exist, empty 03 00 FF if unused)
 *
 * Song steps:
 *   0..99    : Pattern 00..99
 *   100..254 : Tempo change in BPM = step - 54 (46..200 BPM)
 *   0xFF     : End of song (max 255 steps)
 */

import {
  HR16_PREFIX,
  fromBcd,
  packAlesis,
  readBe16,
  readLe16,
  unpackAlesis,
  writeBe16,
  writeLe16,
} from "./sysex.js";

export const HR16_MEM_BASE = 0x8200;
export const HR16_MEM_END = 0xff00;
export const HR16_MAX_BYTES = HR16_MEM_END - HR16_MEM_BASE; // 32,000 bytes
export const HR16_HDR_SIZE = 0x400;
export const HR16_PAT_HDR = 0x34;
export const HR16_PPQN = 96;
export const HR16_SLOTS = 100;
export const HR16_MAX_SONG_STEPS = 255;

export const HR16_DRUMS = [
  "KICK",
  "SNARE",
  "CLS HAT",
  "MID HAT",
  "OPN HAT",
  "CLAPS",
  "PERC 3",
  "PERC 4",
  "TOM 1",
  "TOM 2",
  "TOM 3",
  "TOM 4",
  "RIDE",
  "CRASH",
  "PERC 1",
  "PERC 2",
];

export const HR16_DEFAULT_NOTES = [36, 38, 42, 44, 46, 39, 62, 64, 50, 48, 45, 41, 51, 49, 56, 54];

// Verified from HR-16 V1.09 firmware ROM (HR16_FORMAT.md section 3.4)
export const HR16_VOICES = [
  '24" Power Kick',
  '22" Deep Kick',
  '22" Power Kick',
  '20" Swift Kick',
  '22" Dbl Hd Kick A',
  '22" Dbl Hd Kick B',
  "22\" 60's Kick",
  '22" Gated Kick',
  "Electronic Kick 1",
  "Electronic Kick 2",
  '8x14" Wood Snare',
  "Ambient Wood Snr",
  '13" Brass Piccolo',
  "Gated Snare",
  "Electronic Snare",
  "Rimshot Snare",
  "Side Stick Snare",
  "Brush Hit Snare",
  '10" Power Tom',
  '16" Pwr Floor Tom',
  '10" Dbl Head Tom',
  '14" Dbl Head Tom',
  "Electronic Tom",
  "Closed Hi Hat A",
  "Closed Hi Hat B",
  "Half Open Hi Hat",
  "Open Hi Hat",
  "Foot Closed Hat",
  "Ride Cymbal",
  "Ride Cymbal Bell",
  "Crash Cymbal",
  "Timbale",
  "High Conga Slap",
  "Low Conga Slap",
  "Small Wood Block",
  "Large Wood Block",
  "Rosewood Claves",
  "Cabasa",
  "Maracas A",
  "Maracas B",
  "Shaker",
  "Agogo Bell",
  "Medium Cow Bell",
  "Large Cow Bell",
  "Triangle",
  "Tambourine",
  "Hand Claps",
  "Finger Snap",
  "Drum Sticks",
];

// Verified from HR-16:B V2.00 firmware ROM (HR16_FORMAT.md section 3.5)
export const HR16B_VOICES = [
  "Monster Kick",
  "Tiled Room Kick",
  "Big Foot",
  "Rap Kick",
  "Techno Kick",
  "Deep Wood Kick",
  "Tight Kick",
  "Combination Snare",
  "Techno Snare",
  "Hi Piccolo Rim",
  "Mid Piccolo Snare",
  "Rap Snare",
  "90's Gated Snare",
  "Reverb Snare",
  "Mid Punch Snare",
  "Fat Snare",
  "Aggressive Snare",
  "Sidestick",
  "Gated Sidestick",
  "Closed Hi Hat",
  "Mid Hi Hat",
  "Open Hi Hat",
  "R&B Closed Hat",
  "Rock Hi Hat",
  "Hi Power Tom",
  "Mid Power Tom",
  "Aggressive Tom",
  "Crash Cymbal",
  "Ride Cymbal",
  "Open Conga",
  "Conga Slap",
  "Ambient Bongo",
  "Cabasa",
  "Fast Cabasa",
  "Tambourine",
  "Gated Claps",
  "Hi Agogo Bell",
  "Bottles",
  "Pipe",
  "Lip Pop",
  "Ambient Puh",
  "Scratch",
  "Synth Block",
  "Torque Wrench",
  "Trash Can",
  "Glass Break",
  "Jam Block",
  "Jam Block (47)",
  "Jam Block (48)",
];

export const HR16_QUANT_LABELS = [
  "1/4",
  "1/6",
  "1/8",
  "1/12",
  "1/16",
  "1/24",
  "1/32",
  "1/48",
  "1/64",
  "Off",
];

export const HR16_PAN_LABELS = ["3L", "2L", "1L", "C", "1R", "2R", "3R"];

export function hr16VoiceName(index, isB = false) {
  const list = isB ? HR16B_VOICES : HR16_VOICES;
  return index >= 0 && index < list.length ? list[index] : `Voice ${index + 1}`;
}

export function isHr16BHeader(header) {
  return Boolean(header && header.length > 0xe7 && header[0xe7] === 0x42); // 'B'
}

export function hasRealHr16Header(header) {
  return Boolean(header && header.length >= HR16_HDR_SIZE && header[0xfe] === 0x27 && header[0xff] === 0xb5);
}

/**
 * Create a valid default HR-16 header when no hardware dump header has been loaded yet.
 */
export function createDefaultHr16Header(tempo = 120) {
  const hdr = new Uint8Array(HR16_HDR_SIZE);
  hdr[0xc8] = 9; // MIDI channel 10
  hdr[0xc9] = 1; // drum triggers in
  hdr[0xca] = 1; // drum triggers out
  hdr[0xcb] = 34; // click note
  for (let i = 0; i < 16; i++) hdr[0xcc + i] = HR16_DEFAULT_NOTES[i];
  hdr[0xdf] = 1; // clock out
  hdr[0xe0] = 1; // auto start
  hdr[0xe4] = 5; // pad dynamics
  hdr[0xe6] = 1; // SysEx enable
  hdr[0xfe] = 0x27;
  hdr[0xff] = 0xb5;
  hdr[0x2d8] = Math.max(20, Math.min(255, tempo));
  hdr[0x2d9] = 24; // 1/16 quantize clocks
  hdr[0x2da] = 4; // 1/16 quantize index
  return hdr;
}

/**
 * Read summary metadata from an HR-16 header.
 */
export function parseHr16HeaderInfo(header) {
  const isB = isHr16BHeader(header);
  let version = "";
  for (let i = 0xe7; i <= 0xeb; i++) {
    const c = header[i];
    if (c >= 0x20 && c < 0x7f) version += String.fromCharCode(c);
  }
  const tempo = header[0x2d8] >= 20 ? header[0x2d8] : 120;
  const quantIdx = header[0x2da] < 10 ? header[0x2da] : 4;
  const swing = header[0x2d5] <= 24 ? header[0x2d5] : 0;
  const channel = (header[0xc8] & 0x0f) + 1;
  const manualKit = header[0xe3] === 1;
  return {
    isB,
    model: isB ? "HR-16:B" : "HR-16",
    version: version.trim(),
    tempo,
    quantize: HR16_QUANT_LABELS[quantIdx],
    swing,
    channel,
    manualKit,
  };
}

/**
 * Parse a single HR-16 pattern record (starting at the 2-byte length field).
 */
export function parseHr16Pattern(raw, label = "") {
  const bytes = raw instanceof Uint8Array ? new Uint8Array(raw) : Uint8Array.from(raw);
  const bcdVal = fromBcd(readLe16(bytes, 2));
  const bcdBeats = bcdVal > 0 ? bcdVal - 1 : 0;

  const kit = [];
  for (let d = 0; d < 16; d++) {
    const off = 4 + d * 3;
    const voice = bytes[off];
    const lvlByte = bytes[off + 1];
    const ptByte = bytes[off + 2];
    const out = (lvlByte >> 7) & 1; // 0 = Mix, 1 = Aux
    const level = Math.min(99, lvlByte & 0x7f);
    const panRaw = Math.min(6, (ptByte >> 5) & 0x07);
    const tune = (ptByte & 0x1f) - 16; // -16..+15
    kit.push({
      drum: d,
      voice,
      out,
      level,
      pan: panRaw - 3, // -3..+3
      panLabel: HR16_PAN_LABELS[panRaw],
      tune,
    });
  }

  const hits = [];
  let tick = 0;
  let ended = false;
  for (let i = HR16_PAT_HDR; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0xff) {
      ended = true;
      break;
    }
    if (b & 0x80) {
      tick += b & 0x7f;
    } else {
      hits.push({
        tick,
        drum: b & 0x0f,
        dynamics: (b >> 4) & 0x07, // 0..7
      });
    }
  }

  const clocks = tick;
  const beats = clocks > 0 ? Math.ceil(clocks / HR16_PPQN) : bcdBeats;
  const usedDrums = [...new Set(hits.map((h) => h.drum))].sort((a, b) => a - b);

  const problems = [];
  if (!ended) problems.push("Missing end-of-pattern marker (0xFF)");
  if (bcdBeats > 0 && clocks > 0 && clocks !== bcdBeats * HR16_PPQN) {
    problems.push(`${clocks} clocks of events vs ${bcdBeats} beats in header`);
  }

  return {
    raw: bytes,
    size: bytes.length,
    beats,
    clocks,
    kit,
    hits,
    usedDrums,
    label, // optional local-only display label (not stored in HR-16 SysEx)
    problems,
  };
}

export function cloneHr16Pattern(pat) {
  if (!pat) return null;
  return parseHr16Pattern(pat.raw, pat.label || "");
}

/**
 * Decode an HR-16 song step byte into a structured step object.
 */
export function decodeHr16Step(byte) {
  if (byte < 100) {
    return { type: "pattern", pattern: byte };
  }
  return { type: "tempo", bpm: Math.max(46, Math.min(200, byte - 54)), rawByte: byte };
}

/**
 * Encode a structured HR-16 song step object back to a byte (0..254).
 */
export function encodeHr16Step(step) {
  if (step.type === "pattern") {
    return Math.max(0, Math.min(99, step.pattern | 0));
  }
  const bpm = Math.max(46, Math.min(200, Math.round(step.bpm || 120)));
  return bpm + 54;
}

/**
 * Parse an HR-16 song record (starting at the 2-byte length field).
 */
export function parseHr16Song(raw, label = "") {
  const steps = [];
  let ended = false;
  for (let i = 2; i < raw.length; i++) {
    if (raw[i] === 0xff) {
      ended = true;
      break;
    }
    steps.push(decodeHr16Step(raw[i]));
  }
  return {
    steps,
    label, // optional local-only display label (HR-16 doesn't store song names in SysEx)
    ended,
  };
}

/**
 * Encode an HR-16 song into its binary record (including 2-byte length header and 0xFF terminator).
 */
export function encodeHr16Song(song) {
  const capped = song.steps.slice(0, HR16_MAX_SONG_STEPS);
  const size = 2 + capped.length + 1;
  const out = new Uint8Array(size);
  writeLe16(out, 0, size);
  for (let i = 0; i < capped.length; i++) {
    out[2 + i] = encodeHr16Step(capped[i]);
  }
  out[2 + capped.length] = 0xff;
  return out;
}

export function cloneHr16Song(song) {
  if (!song) return null;
  return {
    label: song.label || "",
    steps: song.steps.map((s) => ({ ...s })),
  };
}

export function createEmptyHr16Song(label = "") {
  return { label, steps: [] };
}

/**
 * Expected unpacked byte length reported by an HR-16 dump header (or 0 if unavailable).
 */
export function hr16HeaderWantLength(img) {
  if (img.length < 0x2cf) return 0;
  const free = readLe16(img, 0x2cd);
  return free >= HR16_MEM_BASE + HR16_HDR_SIZE && free <= HR16_MEM_END
    ? free - HR16_MEM_BASE
    : 0;
}

/**
 * Parse an unpacked HR-16 memory image into patterns[100], songs[100], header, info, and problems.
 */
export function parseHr16Image(img) {
  if (img.length < HR16_HDR_SIZE) {
    throw new Error(`HR-16 dump too short (${img.length} bytes, need at least ${HR16_HDR_SIZE})`);
  }
  const header = new Uint8Array(img.subarray(0, HR16_HDR_SIZE));
  const info = parseHr16HeaderInfo(header);
  const patterns = new Array(HR16_SLOTS).fill(null);
  const songs = new Array(HR16_SLOTS).fill(null);
  const problems = [];

  const want = hr16HeaderWantLength(img);
  if (want && img.length < want) {
    problems.push(`Dump appears truncated: got ${img.length} bytes, header indicates ${want} bytes.`);
  }

  for (let p = 0; p < HR16_SLOTS; p++) {
    const ptr = 0x200 + 2 * p;
    const addr = readBe16(img, ptr);
    if (!addr || !(addr & 0xff00)) continue;
    const at = addr - HR16_MEM_BASE;
    if (at < HR16_HDR_SIZE || at + 3 > img.length) {
      problems.push(`Pattern ${String(p).padStart(2, "0")}: address 0x${addr.toString(16)} outside dump`);
      continue;
    }
    const size = readLe16(img, at);
    if (size < HR16_PAT_HDR + 1 || at + size > img.length) {
      problems.push(`Pattern ${String(p).padStart(2, "0")}: invalid size (${size} bytes)`);
      continue;
    }
    const pat = parseHr16Pattern(img.subarray(at, at + size));
    // Skip truly empty 0-beat patterns with no hits
    if (pat.beats === 0 && pat.hits.length === 0) continue;
    patterns[p] = pat;
    for (const prob of pat.problems) {
      problems.push(`Pattern ${String(p).padStart(2, "0")}: ${prob}`);
    }
  }

  for (let s = 0; s < HR16_SLOTS; s++) {
    const ptr = 0x302 + 2 * s;
    const addr = readBe16(img, ptr);
    if (!addr || !(addr & 0xff00)) continue;
    const at = addr - HR16_MEM_BASE;
    if (at < HR16_HDR_SIZE || at + 3 > img.length) {
      problems.push(`Song ${String(s).padStart(2, "0")}: address 0x${addr.toString(16)} outside dump`);
      continue;
    }
    const size = readLe16(img, at);
    if (size < 3 || at + size > img.length) {
      problems.push(`Song ${String(s).padStart(2, "0")}: invalid size (${size} bytes)`);
      continue;
    }
    const song = parseHr16Song(img.subarray(at, at + size));
    if (!song.ended) {
      problems.push(`Song ${String(s).padStart(2, "0")}: missing end marker (0xFF)`);
    }
    // Song 99 is always present (empty 03 00 FF) per service manual; only surface non-empty songs
    if (song.steps.length === 0) continue;
    songs[s] = song;
  }

  return {
    device: "hr16",
    header,
    hasRealHeader: hasRealHr16Header(header),
    info,
    patterns,
    songs,
    problems,
  };
}

/**
 * Parse a raw HR-16 SysEx message (F0 00 00 0E 01 00 ... F7).
 */
export function parseHr16Sysex(msg) {
  const img = unpackAlesis(msg, HR16_PREFIX);
  return parseHr16Image(img);
}

/**
 * Calculate total unpacked memory size for an HR-16 bank (including mandatory Song 99).
 */
export function measureHr16Bank(patterns, songs) {
  let bytes = HR16_HDR_SIZE;
  for (let p = 0; p < HR16_SLOTS; p++) {
    if (patterns[p]) bytes += patterns[p].raw.length;
  }
  for (let s = 0; s < HR16_SLOTS; s++) {
    if (songs[s]) {
      const steps = Math.min(songs[s].steps.length, HR16_MAX_SONG_STEPS);
      bytes += 2 + steps + 1;
    } else if (s === 99) {
      bytes += 3; // Mandatory empty Song 99 (03 00 FF)
    }
  }
  return bytes;
}

/**
 * Build an unpacked HR-16 memory image from header, patterns[100], and songs[100].
 */
export function buildHr16Image({ header, patterns, songs }) {
  const totalBytes = measureHr16Bank(patterns, songs);
  if (totalBytes > HR16_MAX_BYTES) {
    throw new Error(
      `HR-16 memory overflow: ${totalBytes} bytes exceeds maximum ${HR16_MAX_BYTES} bytes`
    );
  }

  const img = new Uint8Array(totalBytes);
  const baseHeader =
    header && header.length >= HR16_HDR_SIZE ? header : createDefaultHr16Header(120);
  img.set(baseHeader.subarray(0, HR16_HDR_SIZE), 0);

  // Clear pattern & song pointer tables
  img.fill(0, 0x200, 0x2c8);
  img.fill(0, 0x302, 0x3ca);

  let pos = HR16_HDR_SIZE;

  for (let p = 0; p < HR16_SLOTS; p++) {
    const pat = patterns[p];
    if (!pat) continue;
    writeBe16(img, 0x200 + 2 * p, pos + HR16_MEM_BASE);
    img.set(pat.raw, pos);
    writeLe16(img, pos, pat.raw.length);
    pos += pat.raw.length;
  }

  for (let s = 0; s < HR16_SLOTS; s++) {
    const song = songs[s];
    if (!song && s !== 99) continue;
    const rec = song ? encodeHr16Song(song) : Uint8Array.from([3, 0, 0xff]);
    writeBe16(img, 0x302 + 2 * s, pos + HR16_MEM_BASE);
    img.set(rec, pos);
    pos += rec.length;
  }

  const freeAddr = pos + HR16_MEM_BASE;
  writeLe16(img, 0x2cd, freeAddr);
  writeLe16(img, 0x2d1, HR16_MEM_END - freeAddr);

  return img;
}

/**
 * Serialize an HR-16 bank to a complete SysEx message (F0 00 00 0E 01 00 ... F7).
 */
export function buildHr16Sysex(bank) {
  return packAlesis(buildHr16Image(bank), HR16_PREFIX);
}

/**
 * Compute HR-16 song summary (beats, seconds, pattern counts, missing patterns, tempos).
 */
export function analyzeHr16Song(song, patterns, baseTempo = 120) {
  let beats = 0;
  let seconds = 0;
  let bpm = baseTempo >= 20 ? baseTempo : 120;
  let patternSteps = 0;
  const tempos = [];
  const usedPatterns = new Map();
  const missingPatterns = new Set();

  for (const step of song.steps) {
    if (step.type === "tempo") {
      bpm = step.bpm;
      tempos.push(bpm);
    } else {
      patternSteps++;
      const pat = patterns[step.pattern];
      if (!pat) {
        missingPatterns.add(step.pattern);
        continue;
      }
      usedPatterns.set(step.pattern, (usedPatterns.get(step.pattern) || 0) + 1);
      beats += pat.beats;
      seconds += (pat.beats * 60) / bpm;
    }
  }

  return {
    beats,
    seconds,
    patternSteps,
    tempos,
    usedPatterns,
    missingPatterns: [...missingPatterns].sort((a, b) => a - b),
  };
}
