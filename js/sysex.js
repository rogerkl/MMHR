/**
 * Alesis SysEx framing & 7-in-8 MSB-first bit-packing utilities
 * Shared by Alesis MMT-8 (F0 00 00 0E 00) and HR-16 / HR-16:B (F0 00 00 0E 01 00).
 */

export const ALESIS_ID = [0x00, 0x00, 0x0e];
export const MMT8_PREFIX = Uint8Array.from([0xf0, 0x00, 0x00, 0x0e, 0x00]);
export const HR16_PREFIX = Uint8Array.from([0xf0, 0x00, 0x00, 0x0e, 0x01, 0x00]);
export const HR16_REQUEST_DUMP = Uint8Array.from([0xf0, 0x00, 0x00, 0x0e, 0x01, 0x07, 0xf7]);
export const HR16_MIDI_TEST = Uint8Array.from([0xf0, 0x00, 0x00, 0x0e, 0x01, 0x09, 0x00, 0xf7]);

/**
 * Split raw bytes (e.g. from a .syx file) into complete F0 ... F7 SysEx messages.
 */
export function parseSyxMessages(bytes) {
  const messages = [];
  let start = -1;
  let stray = 0;
  let broken = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0xf0) {
      if (start !== -1) broken++;
      start = i;
    } else if (b === 0xf7) {
      if (start !== -1) {
        messages.push(bytes.slice(start, i + 1));
        start = -1;
      } else {
        stray++;
      }
    } else if (start === -1) {
      stray++;
    } else if (b & 0x80) {
      broken++;
      start = -1;
    }
  }
  if (start !== -1) broken++;
  return { messages, stray, broken };
}

/**
 * Check if `msg` starts with `prefix`.
 */
export function hasPrefix(msg, prefix) {
  if (msg.length < prefix.length + 1) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (msg[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Identify an Alesis SysEx dump message.
 * Returns "mmt8", "hr16", or null.
 */
export function detectDevice(msg) {
  if (hasPrefix(msg, HR16_PREFIX)) return "hr16";
  if (hasPrefix(msg, MMT8_PREFIX)) return "mmt8";
  return null;
}

/**
 * Pack 8-bit memory bytes into a 7-bit SysEx message (7 bytes -> 8 MIDI bytes, MSB-first).
 */
export function packAlesis(img, prefix) {
  const packedLen = Math.ceil((img.length * 8) / 7);
  const out = new Uint8Array(prefix.length + packedLen + 1);
  out.set(prefix, 0);
  let pos = prefix.length;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < img.length; i++) {
    acc = ((acc << 8) | img[i]) & 0xffff;
    bits += 8;
    while (bits >= 7) {
      bits -= 7;
      out[pos++] = (acc >> bits) & 0x7f;
    }
  }
  if (bits > 0) {
    out[pos++] = (acc << (7 - bits)) & 0x7f;
  }
  out[pos] = 0xf7;
  return out;
}

/**
 * Unpack a 7-bit Alesis SysEx message payload (after `prefix`, stopping at F7 or any status byte)
 * back into 8-bit memory bytes.
 */
export function unpackAlesis(msg, prefix) {
  if (!hasPrefix(msg, prefix)) {
    throw new Error("SysEx message does not match expected Alesis prefix");
  }
  const maxBytes = Math.floor(((msg.length - prefix.length) * 7) / 8);
  const out = new Uint8Array(maxBytes);
  let pos = 0;
  let acc = 0;
  let bits = 0;
  for (let i = prefix.length; i < msg.length; i++) {
    const b = msg[i];
    if (b & 0x80) break;
    acc = ((acc << 7) | b) & 0x7fff;
    bits += 7;
    if (bits >= 8) {
      bits -= 8;
      out[pos++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, pos);
}

/**
 * Decode little-endian 16-bit BCD value (4 digits).
 */
export function fromBcd(v) {
  return (
    (v & 0x0f) +
    ((v >> 4) & 0x0f) * 10 +
    ((v >> 8) & 0x0f) * 100 +
    ((v >> 12) & 0x0f) * 1000
  );
}

/**
 * Encode integer (0..9999) into 16-bit BCD.
 */
export function toBcd(v) {
  const n = Math.max(0, Math.min(9999, Math.floor(v)));
  return (
    (n % 10) |
    ((Math.floor(n / 10) % 10) << 4) |
    ((Math.floor(n / 100) % 10) << 8) |
    ((Math.floor(n / 1000) % 10) << 12)
  );
}

export function readLe16(buf, off) {
  return buf[off] | (buf[off + 1] << 8);
}

export function writeLe16(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >> 8) & 0xff;
}

export function readBe16(buf, off) {
  return (buf[off] << 8) | buf[off + 1];
}

export function writeBe16(buf, off, val) {
  buf[off] = (val >> 8) & 0xff;
  buf[off + 1] = val & 0xff;
}

export function formatSlot(n) {
  return String(n).padStart(2, "0");
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}
