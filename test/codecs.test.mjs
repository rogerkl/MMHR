import test from "node:test";
import assert from "node:assert/strict";

import {
  HR16_PREFIX,
  MMT8_PREFIX,
  detectDevice,
  fromBcd,
  packAlesis,
  parseSyxMessages,
  toBcd,
  unpackAlesis,
} from "../js/sysex.js";
import {
  MMT8_HDR_SIZE,
  MMT8_MEM_BASE,
  MMT8_MEM_END,
  analyzeMmt8Song,
  buildMmt8Image,
  buildMmt8Sysex,
  parseMmt8Image,
  parseMmt8Sysex,
  setMmt8PartName,
  setMmt8PartTrackChannel,
} from "../js/mmt8.js";
import {
  HR16_HDR_SIZE,
  HR16_MEM_BASE,
  HR16_MEM_END,
  analyzeHr16Song,
  buildHr16Image,
  buildHr16Sysex,
  createDefaultHr16Header,
  parseHr16Image,
  parseHr16Sysex,
} from "../js/hr16.js";
import { WorkspaceStore } from "../js/state.js";
import { PreviewPlayer, getHr16MidiNotes } from "../js/audio.js";
import {
  analyzeMmt8PartChannels,
  encodeVlq,
  exportHr16PatternMidi,
  exportMmt8PartMidi,
  hr16GmNotesForPattern,
} from "../js/midi-export.js";
import {
  TAPE_DEVICE_HR16,
  TAPE_DEVICE_MMT8,
  decodeTapeWav,
} from "../js/tape.js";

/* ---- Test Helpers ---- */

function makeMmt8PartRaw(name, beats, chans, trackEvents = {}) {
  const hdr = new Uint8Array(0x2a);
  const bcd = toBcd(beats + 1);
  hdr[0x12] = bcd & 0xff;
  hdr[0x13] = bcd >> 8;
  for (let j = 0; j < 8; j++) hdr[0x14 + j] = chans[7 - j] || 0;
  const padded = name.padEnd(14, " ");
  for (let i = 0; i < 14; i++) hdr[0x1c + i] = padded.charCodeAt(i);

  const chunks = [hdr];
  let offset = 0x2a;
  for (let j = 0; j < 8; j++) {
    const t = 8 - j;
    hdr[2 + 2 * j] = offset & 0xff;
    hdr[3 + 2 * j] = offset >> 8;
    const evs = trackEvents[t] || [];
    const bytes = [];
    let lastTick = -1;
    for (const ev of evs) {
      let body;
      if (ev.kind === "note") {
        body = [ev.note, ev.vel, ev.ch, (ev.dur >> 8) & 0x7f, ev.dur & 0xff];
      } else if (ev.kind === "cc") {
        body = [ev.cc, 0x80 | ev.val, ev.ch, 0, 0];
      } else if (ev.kind === "pc") {
        body = [122, 0x80 | ev.prog, ev.ch, 0, 0];
      } else if (ev.kind === "bend") {
        body = [124, 0x80, ev.ch, ev.lsb, ev.msb];
      } else if (ev.kind === "syx") {
        body = [125, 0x80 | ev.b0, ev.b1 ?? 0x80, 0, ev.b2 ?? 0x80];
      }
      if (ev.tick !== lastTick) {
        bytes.push(0x80 | body[0], ev.tick & 0xff, ev.tick >> 8, body[1], body[2], body[3], body[4]);
        lastTick = ev.tick;
      } else {
        bytes.push(...body);
      }
    }
    const end = beats * 96;
    bytes.push(0x80, end & 0xff, end >> 8, 0, 0x80, 0, 0);
    const arr = Uint8Array.from(bytes);
    chunks.push(arr);
    offset += arr.length;
  }
  hdr[0] = offset & 0xff;
  hdr[1] = offset >> 8;
  const full = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    full.set(c, pos);
    pos += c.length;
  }
  return full;
}

function makeHr16PatternRaw(beats, hits = [], voice0 = 0) {
  const body = [];
  let t = 0;
  const pushWait = (dt) => {
    while (dt > 0) {
      const c = Math.min(dt, 126);
      body.push(0x80 | c);
      dt -= c;
    }
  };
  for (const [tick, drum, dyn] of hits) {
    if (tick > t) pushWait(tick - t);
    else if (body.length === 0) body.push(0x80);
    t = tick;
    body.push(((dyn & 7) << 4) | (drum & 15));
  }
  pushWait(beats * 96 - t);
  body.push(0xff);

  const total = 0x34 + body.length;
  const out = new Uint8Array(total);
  out[0] = total & 0xff;
  out[1] = total >> 8;
  const bcd = toBcd(beats + 1);
  out[2] = bcd & 0xff;
  out[3] = bcd >> 8;
  for (let d = 0; d < 16; d++) {
    out[4 + 3 * d] = d === 0 ? voice0 : d;
    out[5 + 3 * d] = 90;
    out[6 + 3 * d] = (3 << 5) | 16;
  }
  out.set(body, 0x34);
  return out;
}

/* ---- Tests ---- */

test("Alesis 7-in-8 packing matches MMT-8 specification vectors", () => {
  const a = Uint8Array.from([0xff, 0, 0, 0, 0, 0, 0x01]);
  const packedA = packAlesis(a, MMT8_PREFIX);
  assert.deepEqual(
    [...packedA.subarray(MMT8_PREFIX.length, packedA.length - 1)],
    [0x7f, 0x40, 0, 0, 0, 0, 0, 0x01]
  );

  const b = Uint8Array.from([0x01, 0x80]);
  const packedB = packAlesis(b, MMT8_PREFIX);
  assert.deepEqual(
    [...packedB.subarray(MMT8_PREFIX.length, packedB.length - 1)],
    [0x00, 0x60, 0x00]
  );

  // Round-trip every length 1..48
  for (let n = 1; n <= 48; n++) {
    const raw = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n * 11 + 5) & 0xff);
    const syx = packAlesis(raw, HR16_PREFIX);
    assert.equal(detectDevice(syx), "hr16");
    const unpacked = unpackAlesis(syx, HR16_PREFIX);
    assert.deepEqual([...unpacked.subarray(0, n)], [...raw]);
  }
});

test("BCD helpers & SysEx framing", () => {
  assert.equal(toBcd(17), 0x0017);
  assert.equal(fromBcd(0x0017), 17);
  assert.equal(toBcd(33), 0x0033);
  assert.equal(fromBcd(0x0033), 33);

  const combined = Uint8Array.from([
    0x00, // stray
    0xf0, 0x00, 0x00, 0x0e, 0x00, 0x01, 0x02, 0xf7,
    0xf0, 0x00, 0x00, 0x0e, 0x01, 0x00, 0x05, 0xf7,
  ]);
  const { messages, stray, broken } = parseSyxMessages(combined);
  assert.equal(messages.length, 2);
  assert.equal(stray, 1);
  assert.equal(broken, 0);
  assert.equal(detectDevice(messages[0]), "mmt8");
  assert.equal(detectDevice(messages[1]), "hr16");
});

test("MMT-8 full round-trip, lossless editing, and header preservation", () => {
  const header = new Uint8Array(MMT8_HDR_SIZE);
  header[0xc8] = 0xa0;
  header[0xc9] = 0xa1;
  header[0x1ff] = 0x55;

  const parts = new Array(100).fill(null);
  parts[0] = {
    raw: makeMmt8PartRaw("VERSE ONE", 2, [3, 0, 0, 0, 0, 0, 0, 0], {
      1: [
        { tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 },
        { tick: 0, kind: "note", note: 64, vel: 90, ch: 0, dur: 48 },
        { tick: 96, kind: "pc", prog: 5, ch: 1 },
        { tick: 120, kind: "bend", lsb: 0, msb: 0x50, ch: 1 },
      ],
      2: [{ tick: 10, kind: "syx", b0: 0x43, b1: 0x10 }],
    }),
  };
  parts[5] = {
    raw: makeMmt8PartRaw("CHORUS", 4, [0, 5, 0, 0, 0, 0, 0, 0], {
      2: [{ tick: 0, kind: "cc", cc: 7, val: 110, ch: 4 }],
    }),
  };

  const songs = new Array(100).fill(null);
  songs[0] = {
    tempo: 112,
    name: "MY SONG       ",
    steps: [
      { part: 0, mask: 0xff },
      { part: 5, mask: 0x02 },
    ],
  };

  const syx = buildMmt8Sysex({ header, parts, songs });
  const parsed = parseMmt8Sysex(syx);

  assert.equal(parsed.problems.length, 0);
  assert.equal(parsed.hasRealHeader, true);
  assert.equal(parsed.header[0xc8], 0xa0);
  assert.equal(parsed.header[0x1ff], 0x55);

  // Verify decoded part 00
  const p0 = parsed.parts[0];
  assert.equal(p0.beats, 2);
  assert.equal(p0.name.trim(), "VERSE ONE");
  assert.equal(p0.channels[1], 3);
  assert.equal(p0.tracks[1].length, 4);
  assert.equal(p0.tracks[1][0].note, 60);
  assert.equal(p0.tracks[1][1].note, 64);
  assert.equal(p0.tracks[1][2].kind, "pc");
  assert.equal(p0.tracks[1][3].kind, "bend");
  assert.equal(p0.tracks[2][0].kind, "syx");

  // Lossless rename & track channel edit preserves event bytes identically
  const renamed = setMmt8PartTrackChannel(setMmt8PartName(p0, "INTRO EDIT"), 2, 10);
  assert.equal(renamed.name.trim(), "INTRO EDIT");
  assert.equal(renamed.channels[2], 10);
  assert.deepEqual(renamed.raw.subarray(0x2a), p0.raw.subarray(0x2a));

  // Verify song analysis & re-serialization matches byte-for-byte
  const stats = analyzeMmt8Song(parsed.songs[0], parsed.parts);
  assert.equal(stats.beats, 6);
  assert.deepEqual(stats.missingParts, []);

  const img1 = buildMmt8Image({ header, parts, songs });
  const img2 = buildMmt8Image({ header: parsed.header, parts: parsed.parts, songs: parsed.songs });
  assert.deepEqual(img2, img1);

  // Free pointers check
  const free = img2[0xcf] | (img2[0xd0] << 8);
  const avail = img2[0xd3] | (img2[0xd4] << 8);
  assert.equal(free, img2.length + MMT8_MEM_BASE);
  assert.equal(avail, MMT8_MEM_END - free);
});

test("HR-16 / HR-16:B round-trip, tempo steps, and mandatory Song 99", () => {
  const header = createDefaultHr16Header(115);
  header[0xe7] = "B".charCodeAt(0); // HR-16:B
  header[0x0a] = 0x5a; // don't alter byte

  const patterns = new Array(100).fill(null);
  patterns[0] = { raw: makeHr16PatternRaw(4, [[0, 0, 7], [96, 1, 6], [192, 0, 7], [288, 1, 7]], 4) };
  patterns[7] = { raw: makeHr16PatternRaw(2, [[0, 13, 5], [96, 8, 6]], 2) };

  const songs = new Array(100).fill(null);
  songs[2] = {
    steps: [
      { type: "tempo", bpm: 120 }, // 120 + 54 = 174
      { type: "pattern", pattern: 0 },
      { type: "pattern", pattern: 7 },
      { type: "tempo", bpm: 90 },  // 90 + 54 = 144
      { type: "pattern", pattern: 0 },
    ],
  };

  const img = buildHr16Image({ header, patterns, songs });

  // Mandatory empty Song 99 pointer must be set even though user didn't create Song 99
  const s99Ptr = (img[0x302 + 2 * 99] << 8) | img[0x303 + 2 * 99];
  assert.ok(s99Ptr >= HR16_MEM_BASE + HR16_HDR_SIZE);
  const s99At = s99Ptr - HR16_MEM_BASE;
  assert.deepEqual([...img.subarray(s99At, s99At + 3)], [3, 0, 0xff]);

  // Free pointers
  const free = img[0x2cd] | (img[0x2ce] << 8);
  const avail = img[0x2d1] | (img[0x2d2] << 8);
  assert.equal(free, img.length + HR16_MEM_BASE);
  assert.equal(avail, HR16_MEM_END - free);

  const syx = buildHr16Sysex({ header, patterns, songs });
  const parsed = parseHr16Sysex(syx);
  assert.equal(parsed.problems.length, 0);
  assert.equal(parsed.info.isB, true);
  assert.equal(parsed.header[0x0a], 0x5a);
  assert.equal(parsed.patterns[0].beats, 4);
  assert.equal(parsed.patterns[0].hits.length, 4);
  assert.equal(parsed.patterns[0].kit[0].voice, 4);
  assert.equal(parsed.songs[99], null); // empty mandatory Song 99 hidden from UI list
  assert.equal(parsed.songs[2].steps.length, 5);
  assert.equal(parsed.songs[2].steps[0].bpm, 120);
  assert.equal(parsed.songs[2].steps[3].bpm, 90);

  const stats = analyzeHr16Song(parsed.songs[2], parsed.patterns, 115);
  assert.equal(stats.beats, 10);
  assert.deepEqual(stats.tempos, [120, 90]);
  assert.deepEqual(stats.missingPatterns, []);
});

test("WorkspaceStore: renumber, swap, compact, sort, undo/redo, and multi-dump song merge", () => {
  const store = new WorkspaceStore();

  // Dump A (MMT-8): parts at slots 2, 5, 9; Song 00 uses 5 -> 2
  const partsA = new Array(100).fill(null);
  partsA[2] = { raw: makeMmt8PartRaw("B-PART", 4, [1, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 }] }) };
  partsA[5] = { raw: makeMmt8PartRaw("A-PART", 2, [1, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 62, vel: 100, ch: 0, dur: 48 }] }) };
  partsA[9] = { raw: makeMmt8PartRaw("UNUSED", 8, [1, 0, 0, 0, 0, 0, 0, 0], {}) };
  const songsA = new Array(100).fill(null);
  songsA[0] = {
    tempo: 120,
    name: "SONG A        ",
    steps: [
      { part: 5, mask: 0xff },
      { part: 2, mask: 0x01 },
      { part: 5, mask: 0xff },
    ],
  };
  const parsedA = parseMmt8Image(buildMmt8Image({ header: new Uint8Array(0x200), parts: partsA, songs: songsA }));
  store.replaceBank(parsedA, "dumpA.syx");

  // Swap slot 5 and slot 2 -> song steps must flip (5->2, 2->5, 5->2)
  const swapRes = store.moveOrSwapUnit("mmt8", 5, 2);
  assert.equal(swapRes.swapped, true);
  assert.equal(swapRes.updatedSteps, 3);
  assert.equal(store.banks.mmt8.units[2].name.trim(), "A-PART");
  assert.equal(store.banks.mmt8.units[5].name.trim(), "B-PART");
  assert.deepEqual(
    store.banks.mmt8.songs[0].steps.map((s) => s.part),
    [2, 5, 2]
  );

  // Compact -> 2->0, 5->1, 9->2; song steps become [0, 1, 0]
  const compRes = store.compactUnits("mmt8");
  assert.equal(compRes.moved, 3);
  assert.equal(compRes.updatedSteps, 3);
  assert.deepEqual(
    store.banks.mmt8.songs[0].steps.map((s) => s.part),
    [0, 1, 0]
  );

  // Undo compact -> back to [2, 5, 2]
  assert.equal(store.undo("mmt8"), true);
  assert.deepEqual(
    store.banks.mmt8.songs[0].steps.map((s) => s.part),
    [2, 5, 2]
  );
  // Redo compact -> [0, 1, 0]
  assert.equal(store.redo("mmt8"), true);
  assert.deepEqual(
    store.banks.mmt8.songs[0].steps.map((s) => s.part),
    [0, 1, 0]
  );

  // Now add Dump B as a Source Dump: its Song 00 uses Dump B's part 00 (same slot as Dump A!)
  // and Dump B's part 01 (byte-identical to Dump A's slot 1!).
  const partsB = new Array(100).fill(null);
  partsB[0] = { raw: makeMmt8PartRaw("FROM-B-NEW", 4, [2, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 72, vel: 110, ch: 1, dur: 96 }] }) };
  partsB[1] = { raw: new Uint8Array(store.banks.mmt8.units[1].raw) }; // byte-identical to workspace slot 1!
  const songsB = new Array(100).fill(null);
  songsB[0] = {
    tempo: 132,
    name: "SONG B        ",
    steps: [
      { part: 0, mask: 0xff },
      { part: 1, mask: 0x0f },
    ],
  };
  const parsedB = parseMmt8Image(buildMmt8Image({ header: new Uint8Array(0x200), parts: partsB, songs: songsB }));
  const srcB = store.addSourceDump(parsedB, "dumpB.syx");

  // Import Song 00 + its parts from Dump B:
  // - Song 00 goes to free song slot 01 (since 00 is occupied)
  // - Part 00 from B cannot go to slot 00 (occupied), so goes to first free slot 03
  // - Part 01 from B is byte-identical to workspace slot 01, so it is REUSED (slot 01)!
  const imp = store.importSongFromSource(srcB.id, 0, { includeUnits: true });
  assert.equal(imp.ok, true);
  assert.equal(imp.destSongSlot, 1);
  assert.equal(imp.copiedUnits, 1);
  assert.equal(imp.reusedUnits, 1);
  assert.equal(store.banks.mmt8.units[3].name.trim(), "FROM-B-NEW");
  assert.deepEqual(
    store.banks.mmt8.songs[1].steps.map((s) => s.part),
    [3, 1]
  );

  // Sort by Song Order -> Song 00's parts (0, 1) then Song 01's new part (3 -> becomes 2), then UNUSED (2 -> becomes 3)
  store.sortUnits("mmt8", "songOrder");
  assert.equal(store.banks.mmt8.units[0].name.trim(), "A-PART");
  assert.equal(store.banks.mmt8.units[1].name.trim(), "B-PART");
  assert.equal(store.banks.mmt8.units[2].name.trim(), "FROM-B-NEW");
  assert.equal(store.banks.mmt8.units[3].name.trim(), "UNUSED");
  assert.deepEqual(store.banks.mmt8.songs[0].steps.map((s) => s.part), [0, 1, 0]);
  assert.deepEqual(store.banks.mmt8.songs[1].steps.map((s) => s.part), [2, 1]);
});

test("PreviewPlayer MIDI Out sends MMT-8/HR-16 messages, navigates steps, and flushes notes on stop", () => {
  const sent = [];
  let cleared = 0;
  const mockOut = {
    name: "Mock MIDI Out",
    open: () => Promise.resolve(),
    send: (bytes, ts) => sent.push({ bytes: [...bytes], ts }),
    clear: () => { cleared++; },
  };

  const player = new PreviewPlayer();
  player.setOutputMode("midi");
  player.setMidiOutput(mockOut);

  // MMT-8 song with 2 steps (part 0: note C4 + PC, part 1: note E4)
  const parts = new Array(100).fill(null);
  parts[0] = parseMmt8Image(
    buildMmt8Image({
      header: new Uint8Array(0x200),
      parts: (() => {
        const arr = new Array(100).fill(null);
        arr[0] = {
          raw: makeMmt8PartRaw("P0", 2, [3, 0, 0, 0, 0, 0, 0, 0], {
            1: [
              { tick: 0, kind: "pc", prog: 7, ch: 0 },
              { tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 96 },
            ],
          }),
        };
        return arr;
      })(),
      songs: new Array(100).fill(null),
    })
  ).parts[0];
  parts[1] = parseMmt8Image(
    buildMmt8Image({
      header: new Uint8Array(0x200),
      parts: (() => {
        const arr = new Array(100).fill(null);
        arr[0] = {
          raw: makeMmt8PartRaw("P1", 2, [0, 0, 0, 0, 0, 0, 0, 0], {
            1: [{ tick: 0, kind: "note", note: 64, vel: 110, ch: 4, dur: 96 }],
          }),
        };
        return arr;
      })(),
      songs: new Array(100).fill(null),
    })
  ).parts[0];

  const song = { tempo: 120, name: "TEST          ", steps: [{ part: 0, mask: 0xff }, { part: 1, mask: 0xff }] };
  const stepChanges = [];
  player.onStepChange = (st) => stepChanges.push(st);

  player.playMmt8Song(song, parts, "S00");
  assert.equal(player.isPlayingSong(), true);
  assert.equal(player.getCurrentStep().unitSlot, 0);
  // First step events scheduled immediately on Ch 3 (status 0xC2 & 0x92)
  assert.ok(sent.some((m) => m.bytes[0] === 0xc2 && m.bytes[1] === 7), "Program Change sent on forced Ch 3");
  assert.ok(sent.some((m) => m.bytes[0] === 0x92 && m.bytes[1] === 60 && m.bytes[2] === 100), "Note On C4 sent on Ch 3");

  // Skip to next step -> flushes step 0 notes and fires step 1 note E4 on Ch 5 (0x94)
  player.nextStep();
  assert.equal(player.getCurrentStep().unitSlot, 1);
  assert.ok(cleared >= 1, "clear() called on step skip");
  assert.ok(sent.some((m) => m.bytes[0] === 0x82 && m.bytes[1] === 60), "Note Off flushed for C4");
  assert.ok(sent.some((m) => m.bytes[0] === 0x94 && m.bytes[1] === 64 && m.bytes[2] === 110), "Note On E4 sent on Ch 5");

  player.stop();
  assert.equal(player.playing, false);
  assert.ok(sent.some((m) => m.bytes[0] === 0xb4 && m.bytes[1] === 64 && m.bytes[2] === 0), "Sustain Off CC 64 sent on stop");
  assert.ok(sent.some((m) => m.bytes[0] === 0xb4 && m.bytes[1] === 123 && m.bytes[2] === 0), "All Notes Off CC 123 sent on stop");

  // HR-16 header note extraction
  const hrHdr = createDefaultHr16Header(120);
  hrHdr[0xcc] = 35; // custom kick note
  const notes = getHr16MidiNotes(hrHdr);
  assert.equal(notes[0], 35);
  assert.equal(notes[1], 38);
});

test("PreviewPlayer delayed safety sweep silences lookahead-queued MIDI notes after stop", async () => {
  const sent = [];
  const mockOut = {
    name: "NoClear MIDI Out",
    open: () => Promise.resolve(),
    send: (bytes, ts) => sent.push({ bytes: [...bytes], ts, wallMs: performance.now() }),
    // Simulate Chrome/Linux ALSA where clear() does not cancel queued future messages
    clear: () => {},
  };

  const player = new PreviewPlayer();
  player.setOutputMode("midi");
  player.setMidiOutput(mockOut);

  const parts = new Array(100).fill(null);
  parts[0] = {
    raw: makeMmt8PartRaw("SHORT", 1, [1, 0, 0, 0, 0, 0, 0, 0], {
      1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 4 }], // very short note whose Note Off is also in lookahead!
    }),
  };
  const part = parseMmt8Image(
    buildMmt8Image({ header: new Uint8Array(0x200), parts, songs: new Array(100).fill(null) })
  ).parts[0];

  player.playMmt8Part(part, { tempo: 120, label: "P00" });
  const noteOn = sent.find((m) => m.bytes[0] === 0x90 && m.bytes[1] === 60);
  assert.ok(noteOn && noteOn.ts > performance.now(), "Note On scheduled in lookahead window");

  player.stop();
  const immediateOffs = sent.filter((m) => m.bytes[0] === 0x80 && m.bytes[1] === 60 && m.ts === undefined);
  assert.equal(immediateOffs.length, 1, "Immediate explicit Note Off sent even though future Note Off was queued");

  // Wait for delayed safety sweep (after the queued Note On timestamp)
  await new Promise((r) => setTimeout(r, 90));
  const afterSweepOffs = sent.filter(
    (m) => m.bytes[0] === 0x80 && m.bytes[1] === 60 && m.ts === undefined && m.wallMs > noteOn.ts
  );
  assert.ok(afterSweepOffs.length >= 1, "Safety Note Off sweep fired after queued Note On timestamp");
});

test("PreviewPlayer live mute/unmute tracks while MMT-8 part is playing", async () => {
  const sent = [];
  const mockOut = {
    name: "LiveMute MIDI Out",
    open: () => Promise.resolve(),
    send: (bytes, ts) => sent.push({ bytes: [...bytes], ts }),
    clear: () => {},
  };

  const player = new PreviewPlayer();
  player.setOutputMode("midi");
  player.setMidiOutput(mockOut);

  // Fast 1-beat part (250ms at 240 BPM): Track 1 plays note 60 (Ch 1), Track 2 plays note 67 (Ch 2)
  const parts = new Array(100).fill(null);
  parts[0] = {
    raw: makeMmt8PartRaw("LIVE MUTE", 1, [1, 2, 0, 0, 0, 0, 0, 0], {
      1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 }],
      2: [{ tick: 0, kind: "note", note: 67, vel: 100, ch: 1, dur: 48 }],
    }),
  };
  const part = parseMmt8Image(
    buildMmt8Image({ header: new Uint8Array(0x200), parts, songs: new Array(100).fill(null) })
  ).parts[0];

  // Start playing with both T1 and T2 enabled
  player.playMmt8Part(part, { tempo: 240, trackMask: 0xff, label: "P00" });
  assert.ok(sent.some((m) => m.bytes[0] === 0x90 && m.bytes[1] === 60), "T1 note 60 sent initially");
  assert.ok(sent.some((m) => m.bytes[0] === 0x91 && m.bytes[1] === 67), "T2 note 67 sent initially");

  // Mute Track 1 live (keep Track 2 on)
  sent.length = 0;
  player.setTrackMask(0xff ^ 0x01);
  assert.ok(sent.some((m) => m.bytes[0] === 0x80 && m.bytes[1] === 60 && m.ts === undefined), "Immediate Note Off for muted T1");
  assert.equal(sent.some((m) => m.bytes[0] === 0x81 && m.bytes[1] === 67), false, "T2 is NOT silenced when T1 is muted");

  // Wait one full loop (~280ms at 240 BPM): T2 should trigger again, T1 must NOT trigger Note On
  sent.length = 0;
  await new Promise((r) => setTimeout(r, 290));
  assert.equal(sent.some((m) => m.bytes[0] === 0x90 && m.bytes[1] === 60), false, "Muted T1 stays silent on next loop");
  assert.ok(sent.some((m) => m.bytes[0] === 0x91 && m.bytes[1] === 67), "Unmuted T2 keeps playing on next loop");

  // Unmute Track 1 live and wait one loop: T1 rejoins without stopping playback
  sent.length = 0;
  player.setTrackMask(0xff);
  await new Promise((r) => setTimeout(r, 290));
  assert.ok(sent.some((m) => m.bytes[0] === 0x90 && m.bytes[1] === 60), "Unmuted T1 rejoins on next loop");

  player.stop();
});

test("WorkspaceStore.optimizeUnits deduplicates MMT-8 parts and HR-16 patterns and updates song refs", () => {
  const store = new WorkspaceStore();

  // MMT-8: Slot 00 ("NO PART NAME") and Slot 04 ("VERSE") have identical notes/beats/channels.
  // Slot 02 ("UNIQUE") has different notes. Slot 07 ("VERSE COPY") is another copy of 00/04.
  const parts = new Array(100).fill(null);
  parts[0] = { raw: makeMmt8PartRaw("NO PART NAME", 4, [1, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 }] }) };
  parts[2] = { raw: makeMmt8PartRaw("UNIQUE", 4, [1, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 67, vel: 100, ch: 0, dur: 48 }] }) };
  parts[4] = { raw: makeMmt8PartRaw("VERSE", 4, [1, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 }] }) };
  parts[7] = { raw: makeMmt8PartRaw("VERSE COPY", 4, [1, 0, 0, 0, 0, 0, 0, 0], { 1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 }] }) };

  const songs = new Array(100).fill(null);
  songs[0] = {
    tempo: 120,
    name: "OPT SONG      ",
    steps: [
      { part: 0, mask: 0xff },
      { part: 4, mask: 0x01 },
      { part: 2, mask: 0xff },
      { part: 7, mask: 0x03 },
    ],
  };

  store.replaceBank(
    parseMmt8Image(buildMmt8Image({ header: new Uint8Array(0x200), parts, songs })),
    "dups-mmt8.syx"
  );

  const res = store.optimizeUnits("mmt8");
  assert.equal(res.removedCount, 2);
  assert.equal(res.groupsMerged, 1);
  assert.equal(res.updatedSteps, 2); // steps pointing to 4 and 7 -> 0
  assert.ok(res.bytesSaved > 0);
  // Slot 00 kept and inherited meaningful name "VERSE" from slot 04!
  assert.equal(store.banks.mmt8.units[0].name.trim(), "VERSE");
  assert.equal(store.banks.mmt8.units[2].name.trim(), "UNIQUE");
  assert.equal(store.banks.mmt8.units[4], null);
  assert.equal(store.banks.mmt8.units[7], null);
  assert.deepEqual(store.banks.mmt8.songs[0].steps.map((s) => s.part), [0, 0, 2, 0]);
  // Track masks preserved intact
  assert.deepEqual(store.banks.mmt8.songs[0].steps.map((s) => s.mask), [0xff, 0x01, 0xff, 0x03]);

  // Running optimize again is a clean no-op
  const res2 = store.optimizeUnits("mmt8");
  assert.equal(res2.removedCount, 0);

  // Undo restores all duplicate slots and original song references
  assert.equal(store.undo("mmt8"), true);
  assert.ok(store.banks.mmt8.units[4]);
  assert.ok(store.banks.mmt8.units[7]);
  assert.deepEqual(store.banks.mmt8.songs[0].steps.map((s) => s.part), [0, 4, 2, 7]);

  // HR-16: Patterns 01 and 06 are identical; Pattern 03 has same hits but different kick voice (NOT a duplicate!)
  const patterns = new Array(100).fill(null);
  patterns[1] = { raw: makeHr16PatternRaw(4, [[0, 0, 7], [96, 1, 6]], 0) };
  patterns[3] = { raw: makeHr16PatternRaw(4, [[0, 0, 7], [96, 1, 6]], 5) }; // different voice!
  patterns[6] = { raw: makeHr16PatternRaw(4, [[0, 0, 7], [96, 1, 6]], 0) };
  const hrSongs = new Array(100).fill(null);
  hrSongs[0] = {
    steps: [
      { type: "tempo", bpm: 120 },
      { type: "pattern", pattern: 1 },
      { type: "pattern", pattern: 3 },
      { type: "pattern", pattern: 6 },
    ],
  };

  store.replaceBank(
    parseHr16Image(buildHr16Image({ header: createDefaultHr16Header(120), patterns, songs: hrSongs })),
    "dups-hr16.syx"
  );

  const hrRes = store.optimizeUnits("hr16");
  assert.equal(hrRes.removedCount, 1);
  assert.equal(hrRes.updatedSteps, 1);
  assert.ok(store.banks.hr16.units[1]);
  assert.ok(store.banks.hr16.units[3]); // preserved because voice differs
  assert.equal(store.banks.hr16.units[6], null);
  assert.deepEqual(
    store.banks.hr16.songs[0].steps.map((s) => (s.type === "tempo" ? `T${s.bpm}` : s.pattern)),
    ["T120", 1, 3, 1]
  );

  // Compact HR-16 patterns with offset 10 -> slots 10, 11 and song steps rewritten to 10, 11, 10
  const comp10 = store.compactUnits("hr16", 10);
  assert.equal(comp10.ok, true);
  assert.equal(comp10.moved, 2);
  assert.equal(comp10.updatedSteps, 3);
  assert.equal(store.banks.hr16.units[1], null);
  assert.equal(store.banks.hr16.units[3], null);
  assert.ok(store.banks.hr16.units[10]);
  assert.ok(store.banks.hr16.units[11]);
  assert.deepEqual(
    store.banks.hr16.songs[0].steps.map((s) => (s.type === "tempo" ? `T${s.bpm}` : s.pattern)),
    ["T120", 10, 11, 10]
  );

  // Overflow offset (99 with 2 patterns) rejected cleanly
  const badOff = store.compactUnits("hr16", 99);
  assert.equal(badOff.ok, false);

  // Compact songs with offset 20 -> song moves from 00 to 20
  const songComp = store.compactSongs("hr16", 20);
  assert.equal(songComp.ok, true);
  assert.equal(songComp.moved, 1);
  assert.equal(store.banks.hr16.songs[0], null);
  assert.ok(store.banks.hr16.songs[20]);
});

test("MIDI file export (.mid) for MMT-8 parts (with channel filtering) and HR-16 patterns", () => {
  assert.deepEqual(encodeVlq(0), [0x00]);
  assert.deepEqual(encodeVlq(0x7f), [0x7f]);
  assert.deepEqual(encodeVlq(0x80), [0x81, 0x00]);
  assert.deepEqual(encodeVlq(384), [0x83, 0x00]);

  // MMT-8 part with Track 1 forced to Ch 2, Track 2 using event's own Ch 5, Track 3 on Ch 10 + SysEx
  const parts = new Array(100).fill(null);
  parts[0] = {
    raw: makeMmt8PartRaw("FUNK PART", 4, [2, 0, 10, 0, 0, 0, 0, 0], {
      1: [
        { tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 },
        { tick: 96, kind: "cc", cc: 7, val: 90, ch: 0 },
      ],
      2: [{ tick: 48, kind: "note", note: 48, vel: 110, ch: 4, dur: 48 }],
      3: [
        { tick: 0, kind: "note", note: 36, vel: 120, ch: 9, dur: 24 },
        { tick: 12, kind: "syx", b0: 0x43, b1: 0x10 },
      ],
    }),
  };
  const part = parseMmt8Image(
    buildMmt8Image({ header: new Uint8Array(0x200), parts, songs: new Array(100).fill(null) })
  ).parts[0];

  const chanInfo = analyzeMmt8PartChannels(part);
  assert.deepEqual(
    chanInfo.channels.map((c) => c.channel),
    [2, 5, 10]
  );
  assert.equal(chanInfo.sysexCount, 1);

  // Full export (all channels)
  const full = exportMmt8PartMidi(part, { slot: 3, tempo: 120 });
  assert.equal(new TextDecoder().decode(full.bytes.subarray(0, 4)), "MThd");
  assert.equal(full.bytes[9], 1); // Format 1
  assert.equal(full.bytes[11], 4); // 1 tempo track + 3 data tracks
  assert.equal(full.noteCount, 3);
  assert.equal(full.eventCount, 5); // 3 notes + 1 CC + 1 SysEx
  assert.equal(full.filename, "part_03_FUNK_PART.mid");

  // Channel-filtered export: only Ch 2 and Ch 10, excluding SysEx
  const filtered = exportMmt8PartMidi(part, {
    slot: 3,
    tempo: 120,
    channels: [2, 10],
    includeSysEx: false,
  });
  assert.equal(filtered.noteCount, 2);
  assert.equal(filtered.eventCount, 3); // Ch 2 note + Ch 2 CC + Ch 10 note
  assert.equal(filtered.trackCount, 2); // Track 2 (Ch 5) omitted completely
  assert.equal(filtered.bytes[11], 3); // 1 tempo track + 2 data tracks
  assert.equal(filtered.filename, "part_03_FUNK_PART_ch2-10.mid");

  // Verify no Ch 5 Note On (0x94) appears in filtered bytes, while Ch 2 (0x91) and Ch 10 (0x99) do
  const hasByteSeq = (buf, seq) => {
    for (let i = 0; i <= buf.length - seq.length; i++) {
      if (seq.every((b, j) => buf[i + j] === b)) return true;
    }
    return false;
  };
  assert.equal(hasByteSeq(filtered.bytes, [0x91, 60, 100]), true);
  assert.equal(hasByteSeq(filtered.bytes, [0x99, 36, 120]), true);
  assert.equal(hasByteSeq(filtered.bytes, [0x94, 48, 110]), false);

  // HR-16 pattern export with channel choice + drum filter + GM voice mapping
  const patterns = new Array(100).fill(null);
  patterns[0] = { raw: makeHr16PatternRaw(2, [[0, 0, 7], [48, 1, 5], [96, 0, 6]], 0) };
  const pat = parseHr16Image(
    buildHr16Image({ header: createDefaultHr16Header(120), patterns, songs: new Array(100).fill(null) })
  ).patterns[0];

  const gmNotes = hr16GmNotesForPattern(pat, false);
  assert.equal(gmNotes[0], 36); // Kick -> GM 36

  const hrMid = exportHr16PatternMidi(pat, {
    slot: 5,
    tempo: 115,
    channel: 11,
    drumNotes: gmNotes,
    selectedDrums: [0], // only Kick hits
  });
  assert.equal(new TextDecoder().decode(hrMid.bytes.subarray(0, 4)), "MThd");
  assert.equal(hrMid.noteCount, 2); // 2 kick hits, snare excluded
  assert.equal(hrMid.filename, "pattern_05_ch11.mid");
  assert.equal(hasByteSeq(hrMid.bytes, [0x9a, 36, 127]), true); // Ch 11 (0x9A), note 36, vel 127
});

/* ---- Synthesize an Alesis cassette tape WAV for testing ---- */
function synthTapeWav(deviceByte, recordsMap, { sampleRate = 44100, bit0Hz = 1200, corruptRecord = -1 } = {}) {
  const samples = [];
  const pushCycle = (freq) => {
    const n = Math.round(sampleRate / freq);
    for (let i = 0; i < n; i++) {
      samples.push(Math.round(Math.sin((2 * Math.PI * i) / n) * 24000));
    }
  };
  const pushBit = (b) => pushCycle(b ? bit0Hz * 2 : bit0Hz);
  const pushByte = (v) => {
    for (let i = 0; i < 8; i++) pushBit((v >> i) & 1);
  };

  // Brief silence, then leader (>=200 zero bits, one 1 bit, one 600Hz cycle, ten 0x00 bytes, 55 <dev> 01)
  for (let i = 0; i < 400; i++) samples.push(0);
  for (let i = 0; i < 240; i++) pushBit(0);
  pushBit(1);
  pushCycle(bit0Hz / 2); // 600 Hz
  for (let i = 0; i < 10; i++) pushByte(0x00);
  pushByte(0x55);
  pushByte(deviceByte);
  pushByte(0x01);

  // 200 records (0..199)
  for (let num = 0; num < 200; num++) {
    const data = recordsMap.get(num) || new Uint8Array(0);
    // Separator (~1.75 x 600 Hz cycle = bit0Hz / 3.5), seven 0 bits, 00 00 00 55
    pushCycle(bit0Hz / 3.5);
    for (let i = 0; i < 7; i++) pushBit(0);
    pushByte(0x00);
    pushByte(0x00);
    pushByte(0x00);
    pushByte(0x55);

    const payload = [num, data.length & 0xff, data.length >> 8, ...data];
    let sum = 0;
    let xor = 0;
    for (const v of payload) {
      sum = (sum + v) & 0xffff;
      xor ^= v;
      pushByte(v);
    }
    pushByte((sum >> 8) ^ (num === corruptRecord ? 0xff : 0));
    pushByte(sum & 0xff);
    pushByte(xor);
    pushByte(0x00);
  }

  // Trailer: 60+ 600 Hz cycles
  for (let i = 0; i < 70; i++) pushCycle(bit0Hz / 2);

  // Wrap as 16-bit mono PCM WAV
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, samples[i], true);
  return buf;
}

test("Cassette tape WAV decoder auto-detects and decodes MMT-8 and HR-16 dumps (with speed drift & checksums)", () => {
  // 1. MMT-8 tape (recorded slightly slow at 1165 Hz!)
  const partRaw = makeMmt8PartRaw("TAPE PART", 4, [1, 0, 0, 0, 0, 0, 0, 0], {
    1: [{ tick: 0, kind: "note", note: 60, vel: 100, ch: 0, dur: 48 }],
  });
  // Tape record bytes omit the first 2 length bytes of memory
  const songBytes = Uint8Array.from([124, ...Array.from("TAPE SONG     ", (c) => c.charCodeAt(0)), 0, 0xff, 0xff]);
  const mmtRecs = new Map([
    [0, partRaw.subarray(2)],
    [100, songBytes],
  ]);
  const mmtWav = synthTapeWav(TAPE_DEVICE_MMT8, mmtRecs, { bit0Hz: 1165 });
  const mmtRes = decodeTapeWav(mmtWav);

  assert.equal(mmtRes.decoded.device, "mmt8");
  assert.equal(mmtRes.decoded.goodCount, 200);
  assert.equal(mmtRes.decoded.usedCount, 2);
  assert.equal(mmtRes.decoded.failed.length, 0);
  assert.equal(mmtRes.decoded.missing.length, 0);

  const mmtParsed = parseMmt8Sysex(mmtRes.sysex);
  assert.equal(mmtParsed.problems.length, 0);
  assert.equal(mmtParsed.parts[0].name.trim(), "TAPE PART");
  assert.equal(mmtParsed.parts[0].tracks[1][0].note, 60);
  assert.equal(mmtParsed.songs[0].name.trim(), "TAPE SONG");
  assert.equal(mmtParsed.songs[0].tempo, 124);

  // 2. HR-16 tape with 1 corrupted checksum on record 5
  const patRaw = makeHr16PatternRaw(2, [[0, 0, 7], [96, 1, 6]], 2);
  const hrRecs = new Map([
    [0, patRaw.subarray(2)],
    [5, patRaw.subarray(2)], // will be checksum-corrupted
    [100, Uint8Array.from([174, 0, 0, 0xff])], // 120 BPM, pat 00 x2
  ]);
  const hrWav = synthTapeWav(TAPE_DEVICE_HR16, hrRecs, { corruptRecord: 5 });
  const hrRes = decodeTapeWav(hrWav);

  assert.equal(hrRes.decoded.device, "hr16");
  assert.equal(hrRes.decoded.goodCount, 199);
  assert.equal(hrRes.decoded.failed.length, 1);
  assert.equal(hrRes.decoded.failed[0].number, 5);

  const hrParsed = parseHr16Sysex(hrRes.sysex);
  assert.equal(hrParsed.problems.length, 0);
  assert.equal(hrParsed.patterns[0].beats, 2);
  assert.equal(hrParsed.patterns[0].hits.length, 2);
  assert.equal(hrParsed.patterns[5], null); // corrupted record excluded cleanly
  assert.equal(hrParsed.songs[0].steps.length, 3);
  assert.equal(hrParsed.songs[0].steps[0].bpm, 120);
});
