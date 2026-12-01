/**
 * Alesis MMT-8 SysEx memory dump parser, lossless editor & serializer.
 *
 * Memory layout (from RAM 0x0400 to 0xFF00, max 64,256 bytes):
 *   0x000..0x0C7 : Part 00..99 big-endian RAM pointers (+0x400), 0x0000 = empty
 *   0x0CF..0x0D0 : Free memory start address (little-endian, +0x400)
 *   0x0D3..0x0D4 : Free memory byte count (little-endian, 0xFF00 - free)
 *   0x102..0x1C9 : Song 00..99 big-endian RAM pointers (+0x400), 0x0000 = empty
 *   0x200..      : Parts 00..99 then Songs 00..99 packed contiguously
 *
 * Parts store their raw record bytes (starting at length field) so moving,
 * renumbering, merging, renaming, and editing track channel overrides are 100%
 * lossless (including SysEx, CC, pitch bend, aftertouch, and exact event bytes).
 */

import {
  MMT8_PREFIX,
  fromBcd,
  packAlesis,
  readBe16,
  readLe16,
  unpackAlesis,
  writeBe16,
  writeLe16,
} from "./sysex.js";

export const MMT8_MEM_BASE = 0x0400;
export const MMT8_MEM_END = 0xff00;
export const MMT8_MAX_BYTES = MMT8_MEM_END - MMT8_MEM_BASE; // 64,256 bytes
export const MMT8_HDR_SIZE = 0x200;
export const MMT8_PART_HDR = 0x2a;
export const MMT8_SONG_HDR = 0x11;
export const MMT8_PPQN = 96;
export const MMT8_SLOTS = 100;

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function midiNoteName(note) {
  const oct = Math.floor(note / 12) - 1;
  return `${NOTE_NAMES[note % 12]}${oct}`;
}

export function cleanAsciiName(str, len = 14) {
  let out = "";
  for (let i = 0; i < len; i++) {
    const c = i < str.length ? str.charCodeAt(i) : 0x20;
    out += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : " ";
  }
  return out;
}

export function readAsciiName(buf, off, len = 14) {
  let s = "";
  for (let i = 0; i < len; i++) {
    const c = buf[off + i];
    s += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : " ";
  }
  return s;
}

/**
 * Parse a single MMT-8 track byte slice into decoded events for inspection/playback.
 */
function parseTrack(slice, trackNum, expectedBeats, problems) {
  const events = [];
  let i = 0;
  let tick = 0;
  let syx = null;
  let ended = false;
  let endTick = 0;

  while (i < slice.length) {
    const seven = Boolean(slice[i] & 0x80);
    const stepLen = seven ? 7 : 5;
    if (i + stepLen > slice.length) break;

    let num, v, ch, a1, a2;
    if (seven) {
      tick = slice[i + 1] | (slice[i + 2] << 8);
      num = slice[i] & 0x7f;
      v = slice[i + 3];
      ch = slice[i + 4];
      a1 = slice[i + 5];
      a2 = slice[i + 6];
      syx = null;
    } else {
      num = slice[i];
      v = slice[i + 1];
      ch = slice[i + 2];
      a1 = slice[i + 3];
      a2 = slice[i + 4];
    }
    i += stepLen;

    // End-of-track packet: 80 <tick_lo> <tick_hi> 00 80 00 00
    if (seven && num === 0 && v === 0 && ch === 0x80) {
      ended = true;
      endTick = tick;
      if (expectedBeats > 0 && tick !== expectedBeats * MMT8_PPQN) {
        problems.push(`Track ${trackNum} ends at clock ${tick}, expected ${expectedBeats * MMT8_PPQN}`);
      }
      break;
    }

    if (!(v & 0x80)) {
      const dur = ((a1 & 0x7f) << 8) | a2;
      events.push({
        tick,
        kind: "note",
        channel: ch & 0x0f,
        note: num,
        velocity: v,
        duration: dur,
      });
      syx = null;
    } else if (num === 125) {
      // SysEx data, up to 3 bytes per packet
      const more = [v & 0x7f];
      for (const x of [ch, a2]) {
        if (x & 0x80) break;
        more.push(x);
      }
      if (!syx) {
        syx = [];
        events.push({ tick, kind: "syx", channel: 0, bytes: syx });
      }
      syx.push(...more);
      if (more.length < 3) syx = null;
    } else {
      syx = null;
      const val = v & 0x7f;
      const chan = ch & 0x0f;
      if (num < 122) {
        events.push({ tick, kind: "cc", channel: chan, controller: num, value: val });
      } else if (num === 122) {
        events.push({ tick, kind: "pc", channel: chan, program: val });
      } else if (num === 123) {
        events.push({ tick, kind: "at", channel: chan, value: val });
      } else if (num === 124) {
        events.push({ tick, kind: "bend", channel: chan, lsb: a1 & 0x7f, msb: a2 & 0x7f });
      } else {
        problems.push(`Track ${trackNum}: unknown event code ${num}`);
      }
    }
  }

  if (!ended) {
    problems.push(`Track ${trackNum} missing end-of-track marker`);
  }
  return { events, endTick };
}

/**
 * Parse raw MMT-8 part record bytes (`d`, starting with the 2-byte length field).
 */
export function parseMmt8Part(raw) {
  const bytes = raw instanceof Uint8Array ? new Uint8Array(raw) : Uint8Array.from(raw);
  const bcdVal = fromBcd(readLe16(bytes, 0x12));
  let beats = bcdVal > 0 ? bcdVal - 1 : 0;

  // Channel overrides: index 1..8 (0 = event's own channel, 1..16 = forced channel)
  const channels = {};
  for (let j = 0; j < 8; j++) {
    channels[8 - j] = bytes[0x14 + j];
  }

  const name = readAsciiName(bytes, 0x1c, 14);
  const tracks = {};
  const problems = [];
  let maxEndTick = 0;

  for (let j = 0; j < 8; j++) {
    const t = 8 - j;
    const start = readLe16(bytes, 2 + 2 * j);
    const end = j < 7 ? readLe16(bytes, 4 + 2 * j) : bytes.length;
    const slice = bytes.subarray(Math.min(start, bytes.length), Math.min(end, bytes.length));
    const parsed = parseTrack(slice, t, beats, problems);
    tracks[t] = parsed.events;
    if (parsed.endTick > maxEndTick) maxEndTick = parsed.endTick;
  }

  if (!beats && maxEndTick > 0) {
    beats = Math.ceil(maxEndTick / MMT8_PPQN);
  }

  return {
    raw: bytes,
    size: bytes.length,
    beats,
    name,
    channels,
    tracks,
    problems,
  };
}

/**
 * Return a deep clone of an MMT-8 part object (including cloned raw bytes).
 */
export function cloneMmt8Part(part) {
  if (!part) return null;
  return parseMmt8Part(part.raw);
}

/**
 * Losslessly update an MMT-8 part's name (14 ASCII chars) in its raw bytes.
 */
export function setMmt8PartName(part, newName) {
  const next = new Uint8Array(part.raw);
  const padded = cleanAsciiName(newName, 14);
  for (let i = 0; i < 14; i++) {
    next[0x1c + i] = padded.charCodeAt(i);
  }
  return parseMmt8Part(next);
}

/**
 * Losslessly update a track's channel override (trackNum: 1..8, channel: 0..16).
 */
export function setMmt8PartTrackChannel(part, trackNum, channel) {
  const next = new Uint8Array(part.raw);
  const j = 8 - trackNum;
  if (j >= 0 && j < 8) {
    next[0x14 + j] = Math.max(0, Math.min(16, channel | 0));
  }
  return parseMmt8Part(next);
}

/**
 * Compute summary statistics for an MMT-8 part.
 */
export function getMmt8PartStats(part, trackMask = 0xff) {
  const counts = { note: 0, cc: 0, pc: 0, at: 0, bend: 0, syx: 0 };
  const activeChannels = new Set();
  const activeTracks = [];
  let totalEvents = 0;

  for (let t = 1; t <= 8; t++) {
    const evs = part.tracks[t] || [];
    if (evs.length > 0) activeTracks.push(t);
    if (!((trackMask >> (t - 1)) & 1)) continue;
    const force = part.channels[t];
    for (const ev of evs) {
      totalEvents++;
      if (counts[ev.kind] !== undefined) counts[ev.kind]++;
      if (ev.kind !== "syx") {
        activeChannels.add(force >= 1 && force <= 16 ? force : ev.channel + 1);
      }
    }
  }

  return {
    counts,
    totalEvents,
    activeTracks,
    activeChannels: [...activeChannels].sort((a, b) => a - b),
  };
}

/**
 * Parse an MMT-8 song record.
 */
export function parseMmt8Song(raw) {
  const tempo = raw[2];
  const name = readAsciiName(raw, 3, 14);
  const steps = [];
  for (let i = MMT8_SONG_HDR; i + 1 < raw.length && raw[i] !== 0xff; i += 2) {
    steps.push({ part: raw[i], mask: raw[i + 1] });
  }
  return {
    tempo: tempo >= 20 && tempo <= 250 ? tempo : 120,
    name,
    steps,
  };
}

/**
 * Serialize an MMT-8 song back into its binary record (including 2-byte length header).
 */
export function encodeMmt8Song(song) {
  const size = MMT8_SONG_HDR + song.steps.length * 2 + 1;
  const out = new Uint8Array(size);
  writeLe16(out, 0, size);
  out[2] = Math.max(20, Math.min(250, Math.round(song.tempo || 120)));
  const padded = cleanAsciiName(song.name || "NO SONG NAME", 14);
  for (let i = 0; i < 14; i++) {
    out[3 + i] = padded.charCodeAt(i);
  }
  let pos = MMT8_SONG_HDR;
  for (const step of song.steps) {
    out[pos++] = Math.max(0, Math.min(99, step.part | 0));
    out[pos++] = step.mask & 0xff;
  }
  out[pos] = 0xff;
  return out;
}

export function cloneMmt8Song(song) {
  if (!song) return null;
  return {
    tempo: song.tempo,
    name: song.name,
    steps: song.steps.map((s) => ({ part: s.part, mask: s.mask })),
  };
}

export function createEmptyMmt8Song(name = "NEW SONG", tempo = 120) {
  return {
    tempo,
    name: cleanAsciiName(name, 14),
    steps: [],
  };
}

/**
 * Expected unpacked byte length reported by an MMT-8 dump header (or 0 if unavailable).
 */
export function mmt8HeaderWantLength(img) {
  if (img.length < 0xd1) return 0;
  const free = readLe16(img, 0xcf);
  return free >= MMT8_MEM_BASE + MMT8_HDR_SIZE && free <= MMT8_MEM_END
    ? free - MMT8_MEM_BASE
    : 0;
}

/**
 * Check if an MMT-8 header came from a real dump (has non-zero system bytes/free ptr).
 */
export function hasRealMmt8Header(header) {
  if (!header || header.length < MMT8_HDR_SIZE) return false;
  return header[0xcf] !== 0 || header[0xd0] !== 0 || header[0xc8] !== 0;
}

/**
 * Parse an unpacked MMT-8 memory image into parts (Array[100]), songs (Array[100]), header, and problems.
 */
export function parseMmt8Image(img) {
  if (img.length < MMT8_HDR_SIZE) {
    throw new Error(`MMT-8 dump too short (${img.length} bytes, need at least ${MMT8_HDR_SIZE})`);
  }
  const header = new Uint8Array(img.subarray(0, MMT8_HDR_SIZE));
  const parts = new Array(MMT8_SLOTS).fill(null);
  const songs = new Array(MMT8_SLOTS).fill(null);
  const problems = [];

  const want = mmt8HeaderWantLength(img);
  if (want && img.length < want) {
    problems.push(`Dump appears truncated: got ${img.length} bytes, header indicates ${want} bytes.`);
  }

  for (let p = 0; p < MMT8_SLOTS; p++) {
    const ptr = 2 * p;
    if (!img[ptr]) continue;
    const addr = readBe16(img, ptr);
    const at = addr - MMT8_MEM_BASE;
    if (at < MMT8_HDR_SIZE || at + 2 > img.length) {
      problems.push(`Part ${String(p).padStart(2, "0")}: pointer 0x${addr.toString(16)} outside dump`);
      continue;
    }
    const size = readLe16(img, at);
    if (size < MMT8_PART_HDR || at + size > img.length) {
      problems.push(`Part ${String(p).padStart(2, "0")}: invalid size (${size} bytes)`);
      continue;
    }
    const part = parseMmt8Part(img.subarray(at, at + size));
    parts[p] = part;
    for (const prob of part.problems) {
      problems.push(`Part ${String(p).padStart(2, "0")}: ${prob}`);
    }
  }

  for (let s = 0; s < MMT8_SLOTS; s++) {
    const ptr = 0x102 + 2 * s;
    if (!img[ptr]) continue;
    const addr = readBe16(img, ptr);
    const at = addr - MMT8_MEM_BASE;
    if (at < MMT8_HDR_SIZE || at + 2 > img.length) {
      problems.push(`Song ${String(s).padStart(2, "0")}: pointer 0x${addr.toString(16)} outside dump`);
      continue;
    }
    const size = readLe16(img, at);
    if (size < MMT8_SONG_HDR || at + size > img.length) {
      problems.push(`Song ${String(s).padStart(2, "0")}: invalid size (${size} bytes)`);
      continue;
    }
    songs[s] = parseMmt8Song(img.subarray(at, at + size));
  }

  return {
    device: "mmt8",
    header,
    hasRealHeader: hasRealMmt8Header(header),
    parts,
    songs,
    problems,
  };
}

/**
 * Parse a raw MMT-8 SysEx message (F0 00 00 0E 00 ... F7).
 */
export function parseMmt8Sysex(msg) {
  const img = unpackAlesis(msg, MMT8_PREFIX);
  return parseMmt8Image(img);
}

/**
 * Calculate total unpacked memory size for an MMT-8 bank.
 */
export function measureMmt8Bank(parts, songs) {
  let bytes = MMT8_HDR_SIZE;
  for (let p = 0; p < MMT8_SLOTS; p++) {
    if (parts[p]) bytes += parts[p].raw.length;
  }
  for (let s = 0; s < MMT8_SLOTS; s++) {
    if (songs[s]) bytes += MMT8_SONG_HDR + songs[s].steps.length * 2 + 1;
  }
  return bytes;
}

/**
 * Build an unpacked MMT-8 memory image from header, parts[100], and songs[100].
 */
export function buildMmt8Image({ header, parts, songs }) {
  const totalBytes = measureMmt8Bank(parts, songs);
  if (totalBytes > MMT8_MAX_BYTES) {
    throw new Error(
      `MMT-8 memory overflow: ${totalBytes} bytes exceeds maximum ${MMT8_MAX_BYTES} bytes`
    );
  }

  const img = new Uint8Array(totalBytes);
  if (header && header.length >= MMT8_HDR_SIZE) {
    img.set(header.subarray(0, MMT8_HDR_SIZE), 0);
  }

  // Clear part & song pointer tables
  img.fill(0, 0x000, 0x0c8);
  img.fill(0, 0x102, 0x1ca);

  let pos = MMT8_HDR_SIZE;

  for (let p = 0; p < MMT8_SLOTS; p++) {
    const part = parts[p];
    if (!part) continue;
    writeBe16(img, 2 * p, pos + MMT8_MEM_BASE);
    img.set(part.raw, pos);
    // Ensure stored length matches raw byte length
    writeLe16(img, pos, part.raw.length);
    pos += part.raw.length;
  }

  for (let s = 0; s < MMT8_SLOTS; s++) {
    const song = songs[s];
    if (!song) continue;
    const rec = encodeMmt8Song(song);
    writeBe16(img, 0x102 + 2 * s, pos + MMT8_MEM_BASE);
    img.set(rec, pos);
    pos += rec.length;
  }

  const freeAddr = pos + MMT8_MEM_BASE;
  writeLe16(img, 0xcf, freeAddr);
  writeLe16(img, 0xd3, MMT8_MEM_END - freeAddr);

  return img;
}

/**
 * Serialize an MMT-8 bank to a complete SysEx message (F0 00 00 0E 00 ... F7).
 */
export function buildMmt8Sysex(bank) {
  return packAlesis(buildMmt8Image(bank), MMT8_PREFIX);
}

/**
 * Compute MMT-8 song summary (total beats, seconds, unique parts, missing parts, active channels).
 */
export function analyzeMmt8Song(song, parts) {
  let beats = 0;
  const usedParts = new Map();
  const missingParts = new Set();
  const channels = new Set();

  for (const step of song.steps) {
    const p = parts[step.part];
    if (!p) {
      missingParts.add(step.part);
      continue;
    }
    usedParts.set(step.part, (usedParts.get(step.part) || 0) + 1);
    beats += p.beats;
    const st = getMmt8PartStats(p, step.mask);
    for (const ch of st.activeChannels) channels.add(ch);
  }

  const seconds = song.tempo > 0 ? (beats * 60) / song.tempo : 0;
  return {
    beats,
    seconds,
    usedParts,
    missingParts: [...missingParts].sort((a, b) => a - b),
    channels: [...channels].sort((a, b) => a - b),
  };
}
