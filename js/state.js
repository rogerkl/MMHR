/**
 * Workspace state management for MMT-8 and HR-16 banks:
 * - Active banks (parts/patterns 00-99, songs 00-99, hardware header)
 * - Source dump library for combining items from multiple dumps
 * - Automatic song reference remapping on move/swap/compact/sort/import
 * - Undo / Redo history per device
 */

import {
  MMT8_HDR_SIZE,
  MMT8_SLOTS,
  cloneMmt8Part,
  cloneMmt8Song,
  createEmptyMmt8Song,
  hasRealMmt8Header,
  measureMmt8Bank,
  setMmt8PartName,
  setMmt8PartTrackChannel,
} from "./mmt8.js";
import {
  HR16_SLOTS,
  cloneHr16Pattern,
  cloneHr16Song,
  createDefaultHr16Header,
  createEmptyHr16Song,
  hasRealHr16Header,
  measureHr16Bank,
  parseHr16HeaderInfo,
} from "./hr16.js";

const MAX_HISTORY = 50;

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Build a content fingerprint string for a part/pattern used to detect duplicates.
 * - MMT-8: compares length, track offsets, BCD beats, track channel overrides, and all
 *   track event bytes — ignoring only the 14-byte ASCII part name (0x1C..0x29).
 * - HR-16: compares the full pattern record bytes (beats, 48-byte kit, and hit stream).
 */
function unitContentKey(device, unit) {
  const raw = unit.raw;
  if (device === "mmt8") {
    let key = `${raw.length}:`;
    for (let i = 0; i < raw.length; i++) {
      if (i >= 0x1c && i < 0x2a) continue; // skip 14-byte part name
      key += raw[i].toString(16).padStart(2, "0");
    }
    return key;
  }
  let key = `${raw.length}:`;
  for (let i = 0; i < raw.length; i++) {
    key += raw[i].toString(16).padStart(2, "0");
  }
  return key;
}

function hasMeaningfulMmt8Name(part) {
  const n = (part.name || "").trim();
  return Boolean(n && n !== "NO PART NAME");
}

export function createEmptyBank(device) {
  if (device === "mmt8") {
    return {
      device: "mmt8",
      name: "Untitled MMT-8 Bank",
      header: new Uint8Array(MMT8_HDR_SIZE),
      hasRealHeader: false,
      headerSource: "Default (zeros)",
      units: new Array(MMT8_SLOTS).fill(null), // parts 00..99
      songs: new Array(MMT8_SLOTS).fill(null), // songs 00..99
    };
  }
  const header = createDefaultHr16Header(120);
  return {
    device: "hr16",
    name: "Untitled HR-16 Bank",
    header,
    hasRealHeader: false,
    headerSource: "Default (synthesized)",
    info: parseHr16HeaderInfo(header),
    units: new Array(HR16_SLOTS).fill(null), // patterns 00..99
    songs: new Array(HR16_SLOTS).fill(null), // songs 00..99
  };
}

export function cloneBank(bank) {
  const isMmt = bank.device === "mmt8";
  const header = new Uint8Array(bank.header);
  const cloned = {
    device: bank.device,
    name: bank.name,
    header,
    hasRealHeader: bank.hasRealHeader,
    headerSource: bank.headerSource,
    units: bank.units.map((u) => (isMmt ? cloneMmt8Part(u) : cloneHr16Pattern(u))),
    songs: bank.songs.map((s) => (isMmt ? cloneMmt8Song(s) : cloneHr16Song(s))),
  };
  if (!isMmt) {
    cloned.info = parseHr16HeaderInfo(header);
  }
  return cloned;
}

/**
 * Convert a parsed dump (from parseMmt8Sysex / parseHr16Sysex) into a bank object.
 */
export function bankFromParsed(parsed, sourceName = "Dump") {
  if (parsed.device === "mmt8") {
    const header = new Uint8Array(parsed.header);
    return {
      device: "mmt8",
      name: sourceName,
      header,
      hasRealHeader: parsed.hasRealHeader,
      headerSource: parsed.hasRealHeader ? sourceName : "Blank header",
      units: parsed.parts.map((p) => cloneMmt8Part(p)),
      songs: parsed.songs.map((s) => cloneMmt8Song(s)),
    };
  }
  const header = new Uint8Array(parsed.header);
  return {
    device: "hr16",
    name: sourceName,
    header,
    hasRealHeader: parsed.hasRealHeader,
    headerSource: parsed.hasRealHeader ? sourceName : "Default header",
    info: parseHr16HeaderInfo(header),
    units: parsed.patterns.map((p) => cloneHr16Pattern(p)),
    songs: parsed.songs.map((s) => cloneHr16Song(s)),
  };
}

/**
 * Rewrite all song step references according to a mapping Map<oldSlot, newSlot>.
 * Returns the number of song steps modified.
 */
export function remapSongs(device, songs, mapping) {
  let updated = 0;
  for (let s = 0; s < songs.length; s++) {
    const song = songs[s];
    if (!song) continue;
    for (const step of song.steps) {
      if (device === "mmt8") {
        if (mapping.has(step.part)) {
          const next = mapping.get(step.part);
          if (next !== step.part) {
            step.part = next;
            updated++;
          }
        }
      } else if (step.type === "pattern") {
        if (mapping.has(step.pattern)) {
          const next = mapping.get(step.pattern);
          if (next !== step.pattern) {
            step.pattern = next;
            updated++;
          }
        }
      }
    }
  }
  return updated;
}

/**
 * Build a map of which songs use each part/pattern slot.
 */
export function computeUnitUsage(bank) {
  const usage = new Map();
  for (let s = 0; s < bank.songs.length; s++) {
    const song = bank.songs[s];
    if (!song) continue;
    for (const step of song.steps) {
      const slot = bank.device === "mmt8" ? step.part : step.type === "pattern" ? step.pattern : -1;
      if (slot < 0 || slot >= 100) continue;
      let entry = usage.get(slot);
      if (!entry) {
        entry = { stepCount: 0, songs: new Set() };
        usage.set(slot, entry);
      }
      entry.stepCount++;
      entry.songs.add(s);
    }
  }
  const result = new Map();
  for (const [slot, entry] of usage.entries()) {
    result.set(slot, {
      stepCount: entry.stepCount,
      songs: [...entry.songs].sort((a, b) => a - b),
    });
  }
  return result;
}

export function countOccupied(arr) {
  let n = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]) n++;
  }
  return n;
}

export function findFreeSlot(arr, preferred = 0) {
  if (preferred >= 0 && preferred < arr.length && !arr[preferred]) return preferred;
  for (let i = 0; i < arr.length; i++) {
    if (!arr[i]) return i;
  }
  return -1;
}

export class WorkspaceStore {
  constructor() {
    this.activeDevice = "mmt8";
    this.autoFixSongs = true;
    this.reuseIdenticalOnImport = true;
    this.banks = {
      mmt8: createEmptyBank("mmt8"),
      hr16: createEmptyBank("hr16"),
    };
    this.history = {
      mmt8: { undo: [], redo: [] },
      hr16: { undo: [], redo: [] },
    };
    this.sources = []; // { id, device, name, loadedAt, bank }
    this.nextSourceId = 1;
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(detail = {}) {
    for (const fn of this.listeners) fn(detail);
  }

  getBank(device = this.activeDevice) {
    return this.banks[device];
  }

  isBankEmpty(device) {
    const b = this.banks[device];
    return countOccupied(b.units) === 0 && countOccupied(b.songs) === 0;
  }

  measureBank(device = this.activeDevice) {
    const b = this.banks[device];
    return device === "mmt8"
      ? measureMmt8Bank(b.units, b.songs)
      : measureHr16Bank(b.units, b.songs);
  }

  pushUndo(device) {
    const h = this.history[device];
    h.undo.push(cloneBank(this.banks[device]));
    if (h.undo.length > MAX_HISTORY) h.undo.shift();
    h.redo.length = 0;
  }

  canUndo(device = this.activeDevice) {
    return this.history[device].undo.length > 0;
  }

  canRedo(device = this.activeDevice) {
    return this.history[device].redo.length > 0;
  }

  undo(device = this.activeDevice) {
    const h = this.history[device];
    if (!h.undo.length) return false;
    h.redo.push(cloneBank(this.banks[device]));
    this.banks[device] = h.undo.pop();
    this.emit({ type: "undo", device });
    return true;
  }

  redo(device = this.activeDevice) {
    const h = this.history[device];
    if (!h.redo.length) return false;
    h.undo.push(cloneBank(this.banks[device]));
    this.banks[device] = h.redo.pop();
    this.emit({ type: "redo", device });
    return true;
  }

  setActiveDevice(device) {
    if (device !== "mmt8" && device !== "hr16") return;
    this.activeDevice = device;
    this.emit({ type: "device", device });
  }

  /**
   * Load a parsed dump directly as the active bank for its device.
   */
  replaceBank(parsed, sourceName) {
    const device = parsed.device;
    this.pushUndo(device);
    this.banks[device] = bankFromParsed(parsed, sourceName);
    this.activeDevice = device;
    this.emit({ type: "replace", device, sourceName });
  }

  /**
   * Add a parsed dump to the Source Dumps library so parts/patterns/songs can be cherry-picked.
   */
  addSourceDump(parsed, sourceName) {
    const id = this.nextSourceId++;
    const entry = {
      id,
      device: parsed.device,
      name: sourceName,
      loadedAt: new Date(),
      bank: bankFromParsed(parsed, sourceName),
    };
    this.sources.push(entry);
    this.emit({ type: "sourceAdded", device: parsed.device, source: entry });
    return entry;
  }

  removeSourceDump(sourceId) {
    const idx = this.sources.findIndex((s) => s.id === sourceId);
    if (idx !== -1) {
      this.sources.splice(idx, 1);
      this.emit({ type: "sourceRemoved", sourceId });
    }
  }

  clearBank(device = this.activeDevice) {
    this.pushUndo(device);
    const prev = this.banks[device];
    const next = createEmptyBank(device);
    // Preserve hardware header if one was loaded
    if (prev.hasRealHeader) {
      next.header = new Uint8Array(prev.header);
      next.hasRealHeader = true;
      next.headerSource = prev.headerSource;
      if (device === "hr16") next.info = parseHr16HeaderInfo(next.header);
    }
    this.banks[device] = next;
    this.emit({ type: "clear", device });
  }

  adoptHeader(device, headerBytes, sourceName) {
    this.pushUndo(device);
    const b = this.banks[device];
    b.header = new Uint8Array(headerBytes.subarray(0, b.header.length));
    b.hasRealHeader =
      device === "mmt8" ? hasRealMmt8Header(b.header) : hasRealHr16Header(b.header);
    b.headerSource = sourceName;
    if (device === "hr16") {
      b.info = parseHr16HeaderInfo(b.header);
    }
    this.emit({ type: "header", device });
  }

  /**
   * Move or swap a part/pattern slot. Updates song references if autoFixSongs is true.
   */
  moveOrSwapUnit(device, fromSlot, toSlot) {
    if (fromSlot === toSlot || fromSlot < 0 || fromSlot >= 100 || toSlot < 0 || toSlot >= 100) {
      return { moved: false, updatedSteps: 0 };
    }
    const bank = this.banks[device];
    if (!bank.units[fromSlot]) return { moved: false, updatedSteps: 0 };

    this.pushUndo(device);
    const tmp = bank.units[toSlot];
    bank.units[toSlot] = bank.units[fromSlot];
    bank.units[fromSlot] = tmp;

    let updatedSteps = 0;
    if (this.autoFixSongs) {
      const map = new Map();
      map.set(fromSlot, toSlot);
      if (tmp) map.set(toSlot, fromSlot);
      updatedSteps = remapSongs(device, bank.songs, map);
    }

    this.emit({ type: "moveUnit", device, fromSlot, toSlot, updatedSteps });
    return { moved: true, swapped: Boolean(tmp), updatedSteps };
  }

  /**
   * Move or swap a song slot.
   */
  moveOrSwapSong(device, fromSlot, toSlot) {
    if (fromSlot === toSlot || fromSlot < 0 || fromSlot >= 100 || toSlot < 0 || toSlot >= 100) {
      return false;
    }
    const bank = this.banks[device];
    if (!bank.songs[fromSlot]) return false;

    this.pushUndo(device);
    const tmp = bank.songs[toSlot];
    bank.songs[toSlot] = bank.songs[fromSlot];
    bank.songs[fromSlot] = tmp;
    this.emit({ type: "moveSong", device, fromSlot, toSlot });
    return true;
  }

  /**
   * Duplicate a part/pattern into the first free slot (or targetSlot if specified and free).
   */
  duplicateUnit(device, slot, targetSlot = -1) {
    const bank = this.banks[device];
    const src = bank.units[slot];
    if (!src) return -1;
    const dest = findFreeSlot(bank.units, targetSlot >= 0 ? targetSlot : slot + 1);
    if (dest < 0) return -1;
    this.pushUndo(device);
    bank.units[dest] = device === "mmt8" ? cloneMmt8Part(src) : cloneHr16Pattern(src);
    this.emit({ type: "duplicateUnit", device, slot, dest });
    return dest;
  }

  duplicateSong(device, slot, targetSlot = -1) {
    const bank = this.banks[device];
    const src = bank.songs[slot];
    if (!src) return -1;
    const dest = findFreeSlot(bank.songs, targetSlot >= 0 ? targetSlot : slot + 1);
    if (dest < 0) return -1;
    this.pushUndo(device);
    bank.songs[dest] = device === "mmt8" ? cloneMmt8Song(src) : cloneHr16Song(src);
    this.emit({ type: "duplicateSong", device, slot, dest });
    return dest;
  }

  deleteUnits(device, slots) {
    const bank = this.banks[device];
    const valid = slots.filter((s) => s >= 0 && s < 100 && bank.units[s]);
    if (!valid.length) return 0;
    this.pushUndo(device);
    for (const s of valid) bank.units[s] = null;
    this.emit({ type: "deleteUnits", device, slots: valid });
    return valid.length;
  }

  deleteSongs(device, slots) {
    const bank = this.banks[device];
    const valid = slots.filter((s) => s >= 0 && s < 100 && bank.songs[s]);
    if (!valid.length) return 0;
    this.pushUndo(device);
    for (const s of valid) bank.songs[s] = null;
    this.emit({ type: "deleteSongs", device, slots: valid });
    return valid.length;
  }

  pruneUnusedUnits(device) {
    const bank = this.banks[device];
    const usage = computeUnitUsage(bank);
    const unused = [];
    for (let i = 0; i < 100; i++) {
      if (bank.units[i] && !usage.has(i)) unused.push(i);
    }
    return this.deleteUnits(device, unused);
  }

  /**
   * Find duplicate parts/patterns by musical content, keep one canonical copy per group
   * (lowest slot index, inheriting a meaningful name/label if the kept slot lacks one),
   * delete the duplicates, and update all song references to point to the kept slot.
   */
  optimizeUnits(device) {
    const bank = this.banks[device];
    const groups = new Map(); // contentKey -> slot[]

    for (let i = 0; i < 100; i++) {
      const u = bank.units[i];
      if (!u) continue;
      const key = unitContentKey(device, u);
      let slots = groups.get(key);
      if (!slots) {
        slots = [];
        groups.set(key, slots);
      }
      slots.push(i);
    }

    const dupGroups = [...groups.values()].filter((slots) => slots.length > 1);
    if (!dupGroups.length) {
      return { removedCount: 0, groupsMerged: 0, updatedSteps: 0, bytesSaved: 0, mapping: new Map() };
    }

    this.pushUndo(device);
    const mapping = new Map();
    let removedCount = 0;
    let bytesSaved = 0;

    for (const slots of dupGroups) {
      const keepSlot = slots[0];
      let kept = bank.units[keepSlot];

      for (let k = 1; k < slots.length; k++) {
        const dupSlot = slots[k];
        const dup = bank.units[dupSlot];
        // If kept slot has a default/empty name/label, inherit a meaningful one from the duplicate
        if (device === "mmt8") {
          if (!hasMeaningfulMmt8Name(kept) && hasMeaningfulMmt8Name(dup)) {
            kept = setMmt8PartName(kept, dup.name);
            bank.units[keepSlot] = kept;
          }
        } else if (!kept.label && dup.label) {
          kept.label = dup.label;
        }
        bytesSaved += dup.raw.length;
        bank.units[dupSlot] = null;
        mapping.set(dupSlot, keepSlot);
        removedCount++;
      }
    }

    const updatedSteps = remapSongs(device, bank.songs, mapping);
    this.emit({
      type: "optimizeUnits",
      device,
      removedCount,
      groupsMerged: dupGroups.length,
      updatedSteps,
      bytesSaved,
    });
    return {
      removedCount,
      groupsMerged: dupGroups.length,
      updatedSteps,
      bytesSaved,
      mapping,
    };
  }

  /**
   * Compact parts/patterns to remove empty gaps starting at `startSlot` (default 0 -> 00..N-1).
   * Updates song references if autoFixSongs is true.
   */
  compactUnits(device, startSlot = 0) {
    const bank = this.banks[device];
    const start = Math.floor(Number(startSlot) || 0);
    const entries = [];
    for (let i = 0; i < 100; i++) {
      if (bank.units[i]) entries.push({ oldSlot: i, unit: bank.units[i] });
    }
    if (!entries.length) {
      return { ok: true, moved: 0, updatedSteps: 0, startSlot: start, mapping: new Map() };
    }
    const maxStart = 100 - entries.length;
    if (start < 0 || start > maxStart) {
      return {
        ok: false,
        error: `Cannot fit ${entries.length} items starting at slot ${String(start).padStart(2, "0")} (max offset is ${String(maxStart).padStart(2, "0")}).`,
      };
    }
    if (entries.every((e, idx) => e.oldSlot === start + idx)) {
      return { ok: true, moved: 0, updatedSteps: 0, startSlot: start, mapping: new Map() };
    }
    this.pushUndo(device);
    const nextUnits = new Array(100).fill(null);
    const map = new Map();
    let moved = 0;
    entries.forEach((e, idx) => {
      const dest = start + idx;
      nextUnits[dest] = e.unit;
      map.set(e.oldSlot, dest);
      if (e.oldSlot !== dest) moved++;
    });
    bank.units = nextUnits;
    const updatedSteps = this.autoFixSongs ? remapSongs(device, bank.songs, map) : 0;
    this.emit({ type: "compactUnits", device, startSlot: start, moved, updatedSteps });
    return { ok: true, moved, updatedSteps, startSlot: start, mapping: map };
  }

  compactSongs(device, startSlot = 0) {
    const bank = this.banks[device];
    const start = Math.floor(Number(startSlot) || 0);
    const entries = [];
    for (let i = 0; i < 100; i++) {
      if (bank.songs[i]) entries.push({ oldSlot: i, song: bank.songs[i] });
    }
    if (!entries.length) {
      return { ok: true, moved: 0, startSlot: start, mapping: new Map() };
    }
    const maxStart = 100 - entries.length;
    if (start < 0 || start > maxStart) {
      return {
        ok: false,
        error: `Cannot fit ${entries.length} songs starting at slot ${String(start).padStart(2, "0")} (max offset is ${String(maxStart).padStart(2, "0")}).`,
      };
    }
    if (entries.every((e, idx) => e.oldSlot === start + idx)) {
      return { ok: true, moved: 0, startSlot: start, mapping: new Map() };
    }
    this.pushUndo(device);
    const nextSongs = new Array(100).fill(null);
    const map = new Map();
    let moved = 0;
    entries.forEach((e, idx) => {
      const dest = start + idx;
      nextSongs[dest] = e.song;
      map.set(e.oldSlot, dest);
      if (e.oldSlot !== dest) moved++;
    });
    bank.songs = nextSongs;
    this.emit({ type: "compactSongs", device, startSlot: start, moved });
    return { ok: true, moved, startSlot: start, mapping: map };
  }

  /**
   * Sort occupied parts/patterns into slots 00..N-1 according to `criterion`:
   *   "songOrder" | "name" | "beats" | "events"
   */
  sortUnits(device, criterion) {
    const bank = this.banks[device];
    const entries = [];
    for (let i = 0; i < 100; i++) {
      if (bank.units[i]) entries.push({ oldSlot: i, unit: bank.units[i] });
    }
    if (entries.length <= 1) return { moved: 0, updatedSteps: 0 };

    // Build song-order rank map for "songOrder"
    const songRank = new Map();
    let rank = 0;
    for (let s = 0; s < 100; s++) {
      const song = bank.songs[s];
      if (!song) continue;
      for (const step of song.steps) {
        const slot = device === "mmt8" ? step.part : step.type === "pattern" ? step.pattern : -1;
        if (slot >= 0 && slot < 100 && !songRank.has(slot)) {
          songRank.set(slot, rank++);
        }
      }
    }

    const eventCount = (u) => {
      if (device === "hr16") return u.hits.length;
      let total = 0;
      for (let t = 1; t <= 8; t++) total += (u.tracks[t] || []).length;
      return total;
    };

    const sorted = [...entries].sort((a, b) => {
      if (criterion === "songOrder") {
        const ra = songRank.has(a.oldSlot) ? songRank.get(a.oldSlot) : 10000 + a.oldSlot;
        const rb = songRank.has(b.oldSlot) ? songRank.get(b.oldSlot) : 10000 + b.oldSlot;
        return ra - rb;
      }
      if (criterion === "name") {
        const na = (device === "mmt8" ? a.unit.name : a.unit.label || "").trim().toLowerCase();
        const nb = (device === "mmt8" ? b.unit.name : b.unit.label || "").trim().toLowerCase();
        if (na && !nb) return -1;
        if (!na && nb) return 1;
        if (na !== nb) return na.localeCompare(nb);
        return a.oldSlot - b.oldSlot;
      }
      if (criterion === "beats") {
        if (a.unit.beats !== b.unit.beats) return a.unit.beats - b.unit.beats;
        return a.oldSlot - b.oldSlot;
      }
      if (criterion === "events") {
        const diff = eventCount(b.unit) - eventCount(a.unit);
        return diff !== 0 ? diff : a.oldSlot - b.oldSlot;
      }
      return a.oldSlot - b.oldSlot;
    });

    this.pushUndo(device);
    const nextUnits = new Array(100).fill(null);
    const map = new Map();
    let moved = 0;
    sorted.forEach((e, idx) => {
      nextUnits[idx] = e.unit;
      map.set(e.oldSlot, idx);
      if (e.oldSlot !== idx) moved++;
    });
    bank.units = nextUnits;
    const updatedSteps = this.autoFixSongs ? remapSongs(device, bank.songs, map) : 0;
    this.emit({ type: "sortUnits", device, criterion, moved, updatedSteps });
    return { moved, updatedSteps };
  }

  /**
   * Manually replace references to `oldSlot` with `newSlot` in one song or all songs.
   */
  replaceUnitInSongs(device, oldSlot, newSlot, songSlot = -1) {
    const bank = this.banks[device];
    const targetSongs = songSlot >= 0 ? [bank.songs[songSlot]] : bank.songs;
    // Preview count first so we don't pollute undo stack on no-op
    let count = 0;
    for (const song of targetSongs) {
      if (!song) continue;
      for (const step of song.steps) {
        const cur = device === "mmt8" ? step.part : step.type === "pattern" ? step.pattern : -1;
        if (cur === oldSlot && oldSlot !== newSlot) count++;
      }
    }
    if (!count) return 0;
    this.pushUndo(device);
    const map = new Map([[oldSlot, newSlot]]);
    const updated = remapSongs(device, targetSongs, map);
    this.emit({ type: "remapSongs", device, oldSlot, newSlot, songSlot, updated });
    return updated;
  }

  /**
   * Create a new empty song in the first free slot (or preferredSlot).
   */
  createSong(device, preferredSlot = 0) {
    const bank = this.banks[device];
    const slot = findFreeSlot(bank.songs, preferredSlot);
    if (slot < 0) return -1;
    this.pushUndo(device);
    bank.songs[slot] =
      device === "mmt8" ? createEmptyMmt8Song(`SONG ${String(slot).padStart(2, "0")}`, 120) : createEmptyHr16Song("");
    this.emit({ type: "createSong", device, slot });
    return slot;
  }

  /**
   * Update a song via an updater callback `fn(song)`. Automatically snapshots undo.
   */
  updateSong(device, slot, updater) {
    const bank = this.banks[device];
    if (!bank.songs[slot]) return false;
    this.pushUndo(device);
    updater(bank.songs[slot]);
    this.emit({ type: "updateSong", device, slot });
    return true;
  }

  /**
   * Edit an MMT-8 part name (14 ASCII chars) losslessly.
   */
  renameMmt8Part(slot, newName) {
    const bank = this.banks.mmt8;
    if (!bank.units[slot]) return false;
    this.pushUndo("mmt8");
    bank.units[slot] = setMmt8PartName(bank.units[slot], newName);
    this.emit({ type: "editUnit", device: "mmt8", slot });
    return true;
  }

  /**
   * Edit an MMT-8 part track channel override (1..8, ch: 0..16) losslessly.
   */
  setMmt8PartChannel(slot, trackNum, channel) {
    const bank = this.banks.mmt8;
    if (!bank.units[slot]) return false;
    this.pushUndo("mmt8");
    bank.units[slot] = setMmt8PartTrackChannel(bank.units[slot], trackNum, channel);
    this.emit({ type: "editUnit", device: "mmt8", slot });
    return true;
  }

  /**
   * Set a local-only label on an HR-16 pattern or song (helps while organizing).
   */
  setHr16Label(kind, slot, label) {
    const bank = this.banks.hr16;
    const target = kind === "song" ? bank.songs[slot] : bank.units[slot];
    if (!target) return false;
    this.pushUndo("hr16");
    target.label = label.trim();
    this.emit({ type: "editLabel", device: "hr16", kind, slot });
    return true;
  }

  /**
   * Import a single part/pattern from a Source Dump into the active bank.
   * Returns { slot, reused } or null if bank is full.
   */
  importUnitFromSource(sourceId, sourceSlot, targetSlot = -1, { allowReuse = false } = {}) {
    const src = this.sources.find((s) => s.id === sourceId);
    if (!src) return null;
    const device = src.device;
    const unit = src.bank.units[sourceSlot];
    if (!unit) return null;
    const bank = this.banks[device];

    if (allowReuse) {
      for (let i = 0; i < 100; i++) {
        if (bank.units[i] && bytesEqual(bank.units[i].raw, unit.raw)) {
          return { slot: i, reused: true };
        }
      }
    }

    const dest = findFreeSlot(bank.units, targetSlot >= 0 ? targetSlot : sourceSlot);
    if (dest < 0) return null;

    this.pushUndo(device);
    // If active bank has no real header yet and source does, inherit it automatically!
    if (!bank.hasRealHeader && src.bank.hasRealHeader) {
      bank.header = new Uint8Array(src.bank.header);
      bank.hasRealHeader = true;
      bank.headerSource = src.name;
      if (device === "hr16") bank.info = parseHr16HeaderInfo(bank.header);
    }
    bank.units[dest] = device === "mmt8" ? cloneMmt8Part(unit) : cloneHr16Pattern(unit);
    this.emit({ type: "importUnit", device, sourceId, sourceSlot, dest });
    return { slot: dest, reused: false };
  }

  /**
   * Import a song from a Source Dump into the active bank.
   * When `includeUnits` is true, automatically copies all parts/patterns referenced by the song
   * into free slots (or reuses byte-identical existing slots if `reuseIdenticalOnImport` is true)
   * and remaps the imported song's steps to the new slot numbers!
   */
  importSongFromSource(sourceId, sourceSlot, { includeUnits = true, targetSongSlot = -1 } = {}) {
    const src = this.sources.find((s) => s.id === sourceId);
    if (!src) return { ok: false, error: "Source dump not found" };
    const device = src.device;
    const srcSong = src.bank.songs[sourceSlot];
    if (!srcSong) return { ok: false, error: "Song slot is empty in source dump" };
    const bank = this.banks[device];

    const destSongSlot = findFreeSlot(bank.songs, targetSongSlot >= 0 ? targetSongSlot : sourceSlot);
    if (destSongSlot < 0) {
      return { ok: false, error: "No free song slots left in workspace" };
    }

    // Determine required source unit slots in order of appearance
    const needed = [];
    const seen = new Set();
    if (includeUnits) {
      for (const step of srcSong.steps) {
        const uSlot = device === "mmt8" ? step.part : step.type === "pattern" ? step.pattern : -1;
        if (uSlot >= 0 && uSlot < 100 && !seen.has(uSlot) && src.bank.units[uSlot]) {
          seen.add(uSlot);
          needed.push(uSlot);
        }
      }
    }

    // Plan slot allocation before mutating (so we fail cleanly if workspace lacks space)
    const mapping = new Map();
    const toCopy = [];
    const reserved = new Set();
    let reusedCount = 0;

    for (const uSlot of needed) {
      const srcUnit = src.bank.units[uSlot];
      let matched = -1;
      if (this.reuseIdenticalOnImport) {
        for (let i = 0; i < 100; i++) {
          if (bank.units[i] && bytesEqual(bank.units[i].raw, srcUnit.raw)) {
            matched = i;
            break;
          }
        }
      }
      if (matched >= 0) {
        mapping.set(uSlot, matched);
        reusedCount++;
      } else {
        // Prefer same slot number if free, otherwise first free slot
        let dest = !bank.units[uSlot] && !reserved.has(uSlot) ? uSlot : -1;
        if (dest < 0) {
          for (let i = 0; i < 100; i++) {
            if (!bank.units[i] && !reserved.has(i)) {
              dest = i;
              break;
            }
          }
        }
        if (dest < 0) {
          return {
            ok: false,
            error: `Not enough free ${device === "mmt8" ? "part" : "pattern"} slots (need ${needed.length})`,
          };
        }
        reserved.add(dest);
        mapping.set(uSlot, dest);
        toCopy.push({ srcSlot: uSlot, destSlot: dest });
      }
    }

    this.pushUndo(device);
    if (!bank.hasRealHeader && src.bank.hasRealHeader) {
      bank.header = new Uint8Array(src.bank.header);
      bank.hasRealHeader = true;
      bank.headerSource = src.name;
      if (device === "hr16") bank.info = parseHr16HeaderInfo(bank.header);
    }

    for (const { srcSlot, destSlot } of toCopy) {
      const srcUnit = src.bank.units[srcSlot];
      bank.units[destSlot] =
        device === "mmt8" ? cloneMmt8Part(srcUnit) : cloneHr16Pattern(srcUnit);
    }

    const clonedSong = device === "mmt8" ? cloneMmt8Song(srcSong) : cloneHr16Song(srcSong);
    if (includeUnits && mapping.size > 0) {
      remapSongs(device, [clonedSong], mapping);
    }
    bank.songs[destSongSlot] = clonedSong;

    this.emit({
      type: "importSong",
      device,
      sourceId,
      sourceSlot,
      destSongSlot,
      copiedUnits: toCopy.length,
      reusedUnits: reusedCount,
    });
    return {
      ok: true,
      destSongSlot,
      copiedUnits: toCopy.length,
      reusedUnits: reusedCount,
      mapping,
    };
  }
}
