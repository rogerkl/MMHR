/**
 * Alesis MMT-8 and HR-16 cassette tape (.wav / PCM audio) -> SysEx decoder.
 *
 * Ported directly from mmt8-hr16-tape-sysex-dump (mmt8_tape2syx.py & hr16_tape2syx.py):
 * - FSK encoding: 1200 Hz cycle = bit 0, 2400 Hz cycle = bit 1 (LSB first), 600 Hz = sync/trailer,
 *   ~1.75x 600 Hz = record separator.
 * - Leader: >=200 zero bits, one 1 bit, one 600 Hz cycle, ten 0x00 bytes, then:
 *     55 80 01 (MMT-8) or 55 81 01 (HR-16).
 * - 200 records (0..99 parts/patterns, 100..199 songs), each with 16-bit sum + XOR checksum.
 * - Auto-detects MMT-8 vs HR-16 from the tape header and builds a valid SysEx memory dump.
 */

import { HR16_PREFIX, MMT8_PREFIX, packAlesis, writeBe16, writeLe16 } from "./sysex.js";
import { MMT8_HDR_SIZE, MMT8_MAX_BYTES, MMT8_MEM_BASE, MMT8_MEM_END } from "./mmt8.js";
import {
  HR16_HDR_SIZE,
  HR16_MAX_BYTES,
  HR16_MEM_BASE,
  HR16_MEM_END,
  createDefaultHr16Header,
} from "./hr16.js";

export const TAPE_DEVICE_MMT8 = 0x80;
export const TAPE_DEVICE_HR16 = 0x81;

/**
 * Parse an uncompressed PCM or IEEE-float RIFF/WAVE file into channel-0 Float32 samples
 * (values in [-1, 1]) plus sampleRate. Throws if not a supported RIFF/WAVE PCM file.
 */
export function parseWavPcm(arrayBuffer) {
  const buf = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 44) throw new Error("File is too short to be a WAV recording");

  const tag = (off) =>
    String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);

  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new Error("Not a RIFF/WAVE file");
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = tag(pos);
    const size = view.getUint32(pos + 4, true);
    const bodyStart = pos + 8;
    if (id === "fmt " && bodyStart + 16 <= buf.length) {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (id === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(size, buf.length - bodyStart);
      break;
    }
    pos = bodyStart + size + (size & 1); // chunks are word-aligned
  }

  if (dataOffset < 0 || !sampleRate || !numChannels) {
    throw new Error("WAV file is missing fmt or data chunk");
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV format code ${audioFormat} (expected PCM or IEEE float)`);
  }

  const bytesPerSample = bitsPerSample >> 3;
  const frameStride = numChannels * bytesPerSample;
  if (!frameStride) throw new Error("Invalid WAV sample width");
  const numFrames = Math.floor(dataSize / frameStride);

  // Build sign array directly (1 = negative, 0 = non-negative) matching mmt8_tape2syx.py
  const neg = new Uint8Array(numFrames);

  if (audioFormat === 1 && bitsPerSample === 8) {
    for (let i = 0; i < numFrames; i++) {
      neg[i] = buf[dataOffset + i * frameStride] < 128 ? 1 : 0;
    }
  } else if (audioFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32)) {
    const msbOff = dataOffset + bytesPerSample - 1;
    for (let i = 0; i < numFrames; i++) {
      neg[i] = buf[msbOff + i * frameStride] >= 128 ? 1 : 0;
    }
  } else if (audioFormat === 3 && bitsPerSample === 32) {
    for (let i = 0; i < numFrames; i++) {
      neg[i] = view.getFloat32(dataOffset + i * frameStride, true) < 0 ? 1 : 0;
    }
  } else {
    throw new Error(`Unsupported WAV bit depth (${bitsPerSample}-bit)`);
  }

  return { sampleRate, numChannels, bitsPerSample, numFrames, neg };
}

/**
 * Convert Float32 PCM samples (e.g. from AudioContext.decodeAudioData) into sign bits.
 */
export function floatSamplesToNeg(samples) {
  const neg = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    neg[i] = samples[i] < 0 ? 1 : 0;
  }
  return neg;
}

/**
 * Measure cycle lengths (in samples) between consecutive zero crossings of both polarities.
 */
function measureCycles(neg) {
  const both = [];
  for (const [prevWanted, nextWanted] of [
    [1, 0],
    [0, 1],
  ]) {
    const at = [];
    for (let i = 0; i + 1 < neg.length; i++) {
      if (neg[i] === prevWanted && neg[i + 1] === nextWanted) {
        at.push(i);
      }
    }
    const periods = new Int32Array(Math.max(0, at.length - 1));
    for (let i = 0; i + 1 < at.length; i++) {
      periods[i] = at[i + 1] - at[i];
    }
    both.push({ at, periods });
  }
  return both;
}

/**
 * Classify cycles into symbols: '0' (1200 Hz), '1' (2400 Hz), 'X' (600 Hz),
 * 'S' (record separator), 'n' (noise), '?' (unknown).
 */
function classifyCycles(periods, sampleRate) {
  const lo = sampleRate / 4800.0;
  const hist = new Map();
  for (let i = 0; i < periods.length; i++) {
    const p = periods[i];
    if (p >= lo) {
      hist.set(p, (hist.get(p) || 0) + 1);
    }
  }
  if (!hist.size) return { symbols: "", p0: 0 };

  let p0 = 0;
  let bestScore = -1;
  for (const [p, count] of hist.entries()) {
    const score =
      hist.has(p - 1) && hist.has(p + 1)
        ? hist.get(p - 1) + count + hist.get(p + 1)
        : count;
    if (score > bestScore) {
      bestScore = score;
      p0 = p;
    }
  }

  const chars = new Array(periods.length);
  for (let i = 0; i < periods.length; i++) {
    const r = periods[i] / p0;
    if (r < 0.3) chars[i] = "n";
    else if (r < 0.65) chars[i] = "1";
    else if (r < 0.85) chars[i] = "?";
    else if (r < 1.3) chars[i] = "0";
    else if (r < 1.5) chars[i] = "?";
    else if (r < 2.75) chars[i] = "X";
    else chars[i] = "S";
  }

  return { symbols: chars.join(""), p0 };
}

function bitsToByteLsb(bits, byteIdx) {
  const off = 8 * byteIdx;
  if (off + 8 > bits.length) return -1;
  let val = 0;
  for (let b = 0; b < 8; b++) {
    const ch = bits.charCodeAt(off + b);
    if (ch === 49) val |= 1 << b; // '1'
    else if (ch !== 48) return -1; // not '0'
  }
  return val;
}

/**
 * Decode an Alesis cassette recording from sign bits (`neg`) and `sampleRate`.
 * Auto-detects MMT-8 vs HR-16 from the tape header (55 80 01 vs 55 81 01).
 */
export function decodeTapeNeg(neg, sampleRate) {
  const both = measureCycles(neg);
  let best = null;

  for (const { at, periods } of both) {
    const { symbols, p0 } = classifyCycles(periods, sampleRate);
    if (!symbols) continue;
    const m = /0{200,}/.exec(symbols);
    if (!m) continue;
    const leaderStart = m.index;
    const searchFrom = m.index + m[0].length + 100;
    const endMatch = searchFrom < symbols.length ? /X{50,}/.exec(symbols.slice(searchFrom)) : null;
    const body = endMatch
      ? symbols.slice(leaderStart, searchFrom + endMatch.index)
      : symbols.slice(leaderStart);

    let bad = 0;
    let xCount = 0;
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c === "X") xCount++;
      else if (c !== "0" && c !== "1" && c !== "S") bad++;
    }
    bad += xCount - 1;

    if (!best || bad < best.bad) {
      best = {
        bad,
        body,
        startSample: at[leaderStart] || 0,
        p0,
        hasTrailer: Boolean(endMatch),
      };
    }
  }

  if (!best) {
    throw new Error("No Alesis cassette leader tone found in this audio file.");
  }

  const warnings = [];
  if (!best.hasTrailer) {
    warnings.push("No trailer tone found: the recording may stop before the end of the dump.");
  }

  const segs = best.body.split("S");
  const head = segs[0];
  const hdrMatch = /1X0{70,90}10101010([01]{8})10000000$/.exec(head);
  let deviceByte = -1;
  if (hdrMatch) {
    const rev = hdrMatch[1];
    deviceByte = 0;
    for (let b = 0; b < 8; b++) {
      if (rev[b] === "1") deviceByte |= 1 << b;
    }
  }

  let device = null;
  if (deviceByte === TAPE_DEVICE_MMT8) device = "mmt8";
  else if (deviceByte === TAPE_DEVICE_HR16) device = "hr16";
  else {
    throw new Error(
      deviceByte >= 0
        ? `Unrecognized Alesis tape header byte 0x${deviceByte.toString(16).toUpperCase()} (expected 0x80 for MMT-8 or 0x81 for HR-16).`
        : "Could not read the Alesis tape header (55 80 01 for MMT-8 or 55 81 01 for HR-16)."
    );
  }

  const records = new Map(); // num (0..199) -> { number, data: Uint8Array, ok: boolean, why: string }

  for (let sIdx = 1; sIdx < segs.length; sIdx++) {
    const g = segs[sIdx];
    const one = g.indexOf("1");
    const bits = one >= 0 ? g.slice(one) : "";

    const b0 = bitsToByteLsb(bits, 0);
    const b1 = bitsToByteLsb(bits, 1);
    const b2 = bitsToByteLsb(bits, 2);
    const b3 = bitsToByteLsb(bits, 3);

    if (b0 !== 0x55 || b1 < 0 || b2 < 0 || b3 < 0) {
      const num = b0 === 0x55 ? b1 : -1;
      if (num >= 0 && num < 200 && !records.has(num)) {
        records.set(num, {
          number: num,
          data: new Uint8Array(0),
          ok: false,
          why: "length not readable",
        });
      } else {
        warnings.push(`Unreadable record after ${records.size} records`);
      }
      continue;
    }

    const num = b1;
    const size = b2 | (b3 << 8);
    const totalBytes = 3 + size + 4; // num, size_lo, size_hi, data[size], sum_hi, sum_lo, xor, 00
    const raw = new Int16Array(totalBytes);
    let minVal = 0;
    for (let k = 0; k < totalBytes; k++) {
      const v = bitsToByteLsb(bits, k + 1);
      raw[k] = v;
      if (v < minVal) minVal = v;
    }

    let rec;
    if (minVal < 0) {
      rec = {
        number: num,
        data: new Uint8Array(0),
        ok: false,
        why: "cut short or noisy cycles",
      };
    } else {
      const data = new Uint8Array(size);
      for (let i = 0; i < size; i++) data[i] = raw[3 + i];
      let sum = 0;
      let xor = 0;
      for (let i = 0; i < 3 + size; i++) {
        sum = (sum + raw[i]) & 0xffff;
        xor ^= raw[i];
      }
      const sumHi = raw[3 + size];
      const sumLo = raw[3 + size + 1];
      const xorGot = raw[3 + size + 2];
      const ok = sumHi === (sum >> 8) && sumLo === (sum & 0xff) && xorGot === xor;
      rec = {
        number: num,
        data,
        ok,
        why: ok ? "" : "checksum mismatch",
      };
    }

    if (num >= 200) {
      warnings.push(`Ignored record with out-of-range number ${num}`);
    } else if (records.has(num) && records.get(num).ok) {
      warnings.push(`Duplicate record ${num} ignored (kept first)`);
    } else {
      records.set(num, rec);
    }
  }

  const missing = [];
  const failed = [];
  let goodCount = 0;
  let usedCount = 0;

  for (let n = 0; n < 200; n++) {
    const r = records.get(n);
    if (!r) {
      missing.push(n);
    } else if (!r.ok) {
      failed.push(r);
    } else {
      goodCount++;
      if (r.data.length > 0) usedCount++;
    }
  }

  return {
    device,
    sampleRate,
    startSec: best.startSample / sampleRate,
    p0: best.p0,
    bit0Hz: sampleRate / best.p0,
    hasTrailer: best.hasTrailer,
    records,
    recordCount: records.size,
    goodCount,
    usedCount,
    missing,
    failed,
    warnings,
  };
}

/**
 * Build a complete Alesis SysEx dump (`Uint8Array`) from a decoded tape result.
 * Optionally accepts an existing `header` (`Uint8Array`) from the user's own machine.
 */
export function buildSysexFromTape(decoded, { header = null, tempo = 100 } = {}) {
  if (decoded.device === "mmt8") {
    let totalLen = MMT8_HDR_SIZE;
    for (let num = 0; num < 200; num++) {
      const r = decoded.records.get(num);
      if (r && r.ok && r.data.length > 0) {
        totalLen += 2 + r.data.length;
      }
    }
    if (totalLen > MMT8_MAX_BYTES) {
      throw new Error(
        `Tape data (${totalLen} bytes) exceeds MMT-8 memory capacity (${MMT8_MAX_BYTES} bytes).`
      );
    }

    const img = new Uint8Array(totalLen);
    if (header && header.length >= MMT8_HDR_SIZE) {
      img.set(header.subarray(0, MMT8_HDR_SIZE), 0);
      img.fill(0, 0x000, 0x0c8);
      img.fill(0, 0x102, 0x1ca);
    }

    let pos = MMT8_HDR_SIZE;
    for (let num = 0; num < 200; num++) {
      const r = decoded.records.get(num);
      if (!r || !r.ok || r.data.length === 0) continue;
      const ptr = num < 100 ? 2 * num : 0x102 + 2 * (num - 100);
      writeBe16(img, ptr, pos + MMT8_MEM_BASE);
      const size = r.data.length + 2;
      writeLe16(img, pos, size);
      img.set(r.data, pos + 2);
      pos += size;
    }

    const free = pos + MMT8_MEM_BASE;
    writeLe16(img, 0xcf, free);
    writeLe16(img, 0xd3, MMT8_MEM_END - free);
    return packAlesis(img, MMT8_PREFIX);
  }

  // HR-16
  const dataMap = new Map();
  for (let num = 0; num < 200; num++) {
    const r = decoded.records.get(num);
    if (r && r.ok && r.data.length > 0) dataMap.set(num, r.data);
  }
  if (!dataMap.has(199)) {
    dataMap.set(199, Uint8Array.from([0xff])); // mandatory empty Song 99
  }

  let totalLen = HR16_HDR_SIZE;
  for (const data of dataMap.values()) {
    totalLen += 2 + data.length;
  }
  if (totalLen > HR16_MAX_BYTES) {
    throw new Error(
      `Tape data (${totalLen} bytes) exceeds HR-16 memory capacity (${HR16_MAX_BYTES} bytes).`
    );
  }

  const img = new Uint8Array(totalLen);
  const baseHdr =
    header && header.length >= HR16_HDR_SIZE ? header : createDefaultHr16Header(tempo);
  img.set(baseHdr.subarray(0, HR16_HDR_SIZE), 0);
  img.fill(0, 0x200, 0x2c8);
  img.fill(0, 0x302, 0x3ca);

  let pos = HR16_HDR_SIZE;
  for (let num = 0; num < 200; num++) {
    const data = dataMap.get(num);
    if (!data) continue;
    const ptr = num < 100 ? 0x200 + 2 * num : 0x302 + 2 * (num - 100);
    writeBe16(img, ptr, pos + HR16_MEM_BASE);
    const size = data.length + 2;
    writeLe16(img, pos, size);
    img.set(data, pos + 2);
    pos += size;
  }

  const free = pos + HR16_MEM_BASE;
  writeLe16(img, 0x2cd, free);
  writeLe16(img, 0x2d1, HR16_MEM_END - free);
  return packAlesis(img, HR16_PREFIX);
}

/**
 * Convenience function: parse a PCM WAV buffer, decode the Alesis tape, and build its SysEx dump.
 * `headerForDevice` is an optional callback `(device) => Uint8Array | null`.
 */
export function decodeTapeWav(arrayBuffer, { headerForDevice = null, tempo = 100 } = {}) {
  const wav = parseWavPcm(arrayBuffer);
  const decoded = decodeTapeNeg(wav.neg, wav.sampleRate);
  const header = headerForDevice ? headerForDevice(decoded.device) : null;
  const sysex = buildSysexFromTape(decoded, { header, tempo });
  return { decoded, sysex, wav };
}

/**
 * Format a human-readable summary of a tape decode result.
 */
export function formatTapeReport(decoded, filename) {
  const isMmt = decoded.device === "mmt8";
  const unitWord = isMmt ? "part" : "pattern";
  const lines = [
    `${filename} — detected ${isMmt ? "Alesis MMT-8" : "Alesis HR-16"} cassette dump`,
    `Audio: ${decoded.sampleRate} Hz, dump starts at ${decoded.startSec.toFixed(2)} s, 0-bit = ${decoded.p0} samples (${Math.round(decoded.bit0Hz)} Hz; nominal 1200 Hz)`,
    `Records: ${decoded.recordCount}/200 read, ${decoded.goodCount} passed checksum, ${decoded.usedCount} non-empty`,
  ];
  for (const w of decoded.warnings) lines.push(`Warning: ${w}`);
  for (const r of decoded.failed) {
    const label = r.number < 100 ? `${unitWord} ${String(r.number).padStart(2, "0")}` : `song ${String(r.number - 100).padStart(2, "0")}`;
    lines.push(`LOST ${label}: ${r.why}`);
  }
  if (decoded.missing.length) {
    const list = decoded.missing
      .slice(0, 20)
      .map((n) => (n < 100 ? `${unitWord} ${String(n).padStart(2, "0")}` : `song ${String(n - 100).padStart(2, "0")}`))
      .join(", ");
    lines.push(`Missing (${decoded.missing.length}): ${list}${decoded.missing.length > 20 ? " …" : ""}`);
  }
  return lines.join("\n");
}
