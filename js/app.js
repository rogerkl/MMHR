/**
 * MMHR — Main application controller.
 * Wires WorkspaceStore, Web MIDI I/O, file drag-and-drop, Web Audio preview,
 * Slot Organizer lists, Part/Pattern Inspectors, Song Editors, and Source Dumps library.
 */

import { detectDevice, formatDuration, formatSlot, parseSyxMessages } from "./sysex.js";
import {
  MMT8_MAX_BYTES,
  analyzeMmt8Song,
  buildMmt8Image,
  buildMmt8Sysex,
  getMmt8PartStats,
  parseMmt8Image,
  parseMmt8Sysex,
} from "./mmt8.js";
import {
  HR16_DRUMS,
  HR16_MAX_BYTES,
  analyzeHr16Song,
  buildHr16Image,
  buildHr16Sysex,
  createDefaultHr16Header,
  parseHr16Image,
  parseHr16Sysex,
} from "./hr16.js";
import { WorkspaceStore, computeUnitUsage, countOccupied } from "./state.js";
import { MidiManager } from "./midi.js";
import { PreviewPlayer, getHr16MidiNotes } from "./audio.js";
import {
  analyzeMmt8PartChannels,
  exportHr16PatternMidi,
  exportMmt8PartMidi,
  hr16GmNotesForPattern,
} from "./midi-export.js";
import {
  buildSysexFromTape,
  decodeTapeNeg,
  floatSamplesToNeg,
  formatTapeReport,
  parseWavPcm,
} from "./tape.js";
import { renderHr16PatternInspector, renderMmt8PartInspector } from "./ui-inspect.js";
import { renderHr16SongEditor, renderMmt8SongEditor, updateSongPlayhead } from "./ui-song.js";

const $ = (id) => document.getElementById(id);

const store = new WorkspaceStore();
const midi = new MidiManager();
const audio = new PreviewPlayer();

// UI selection & view preferences
const ui = {
  selection: {
    mmt8: { kind: null, slot: -1 }, // kind: "unit" | "song"
    hr16: { kind: null, slot: -1 },
  },
  inspectView: {
    trackMask: 0xff,
    partTab: "pianoroll",
    patTab: "grid",
    showAllDrums: false,
  },
  previewTempo: 120,
  sourcesOpen: false,
  sourceTab: new Map(), // sourceId -> "songs" | "units"
  playingKey: null, // e.g. "mmt8:unit:0"
  dragState: null, // { kind: "unit"|"song", fromSlot }
};

let toastTimer = null;
function showToast(text, isErr = false) {
  const el = $("toast");
  el.textContent = text;
  el.className = `toast${isErr ? " err" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3600);
}

function storePref(key, val) {
  try { localStorage.setItem(key, val); } catch {}
}
function loadPref(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

/* ============================================================================
 * Rendering
 * ============================================================================ */

function renderAll() {
  renderTopbar();
  renderStatusStrip();
  renderUnitsList();
  renderSongsList();
  renderDetailPane();
  if (ui.sourcesOpen) renderSourcesDrawer();
}

function renderTopbar() {
  const dev = store.activeDevice;
  $("tabMmt8").classList.toggle("active", dev === "mmt8");
  $("tabMmt8").setAttribute("aria-selected", String(dev === "mmt8"));
  $("tabHr16").classList.toggle("active", dev === "hr16");
  $("tabHr16").setAttribute("aria-selected", String(dev === "hr16"));

  const mb = store.banks.mmt8;
  const hb = store.banks.hr16;
  $("badgeMmt8").textContent = `${countOccupied(mb.units)}p · ${countOccupied(mb.songs)}s`;
  $("badgeHr16").textContent = `${countOccupied(hb.units)}p · ${countOccupied(hb.songs)}s`;

  $("btnUndo").disabled = !store.canUndo(dev);
  $("btnRedo").disabled = !store.canRedo(dev);
  $("sourceCount").textContent = String(store.sources.length);

  const rx = midi.getRxStatus();
  const dot = $("midiDot");
  dot.className = `status-dot ${rx.listening ? "listening" : midi.access ? "ready" : ""}`;
}

function renderStatusStrip() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  $("bankTitle").textContent = bank.name;

  const hdrBadge = $("headerBadge");
  if (bank.hasRealHeader) {
    const extra = dev === "hr16" && bank.info ? ` (${bank.info.model}${bank.info.version ? ` ${bank.info.version}` : ""})` : "";
    hdrBadge.textContent = `Header: ${bank.headerSource}${extra}`;
    hdrBadge.className = "hdr-badge";
  } else {
    hdrBadge.textContent =
      dev === "mmt8"
        ? "Header: Blank (load a real MMT-8 dump header before sending to hardware)"
        : "Header: Synthesized (HR-16 default)";
    hdrBadge.className = "hdr-badge warn";
  }

  const used = store.measureBank(dev);
  const max = dev === "mmt8" ? MMT8_MAX_BYTES : HR16_MAX_BYTES;
  const pct = Math.min(100, (used / max) * 100);
  const fill = $("memFill");
  fill.style.width = `${pct.toFixed(1)}%`;
  fill.className = `mem-fill ${used > max ? "danger" : pct > 85 ? "warn" : ""}`;
  $("memText").textContent = `${used.toLocaleString()} / ${max.toLocaleString()} B`;
  $("btnSaveSyx").disabled = used > max;

  $("chkAutoFix").checked = store.autoFixSongs;
  renderPlayOutChip();
  renderAudioTransport();
}

function syncMidiPlaybackPort() {
  if (!midi.access) {
    audio.setMidiOutput(null);
    return null;
  }
  const outputs = midi.getOutputs();
  const wantedId = $("midiOutSel").value || loadPref("mmhr.midiOut");
  const port = outputs.find((o) => o.id === wantedId) || outputs[0] || null;
  audio.setMidiOutput(port);
  return port;
}

function renderPlayOutChip() {
  const mode = audio.outputMode;
  $("selPlayOut").value = mode;
  const chip = $("playOutChip");
  const port = syncMidiPlaybackPort();
  const wantsMidi = mode === "midi" || mode === "both";
  chip.classList.toggle("midi-active", wantsMidi && Boolean(port));
  chip.classList.toggle("midi-missing", wantsMidi && !port);
  if (wantsMidi) {
    chip.title = port
      ? `Playback MIDI Out → ${port.name} (change in MIDI I/O)`
      : "No MIDI output port assigned — open MIDI I/O to select one";
  } else {
    chip.title = "Preview playback via browser Web Audio synth";
  }
}

async function ensureMidiPlaybackReady() {
  const mode = audio.outputMode;
  if (mode === "audio") return true;
  if (!midi.access) {
    const ok = await midi.init();
    if (ok) refreshMidiPorts();
  }
  const port = syncMidiPlaybackPort();
  renderPlayOutChip();
  if (!port && mode === "midi") {
    showToast(
      midi.error || "No MIDI output port available — open MIDI I/O to select an interface.",
      true
    );
    return false;
  }
  if (!port && mode === "both") {
    showToast("No MIDI output port found — playing via Web Audio only.");
  }
  return true;
}

function renderAudioTransport() {
  const bar = $("audioTransport");
  if (!audio.playing) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  const isSong = audio.isPlayingSong();
  $("btnPrevStep").classList.toggle("hidden", !isSong);
  $("btnNextStep").classList.toggle("hidden", !isSong);
  const step = audio.getCurrentStep();
  if (isSong && step) {
    $("nowPlayingText").textContent = `${audio.label} · St ${step.segIdx + 1}/${step.totalSegs} · P${formatSlot(step.unitSlot)} ${step.unitLabel}`;
  } else {
    $("nowPlayingText").textContent = audio.label;
  }
}

function updatePlayingUnitHighlight() {
  const dev = store.activeDevice;
  let activeUnitSlot = -1;
  if (audio.playing && ui.playingKey) {
    if (ui.playingKey.startsWith(`${dev}:song:`)) {
      const step = audio.getCurrentStep();
      if (step) activeUnitSlot = step.unitSlot;
    } else if (ui.playingKey.startsWith(`${dev}:unit:`)) {
      activeUnitSlot = Number(ui.playingKey.split(":")[2]);
    }
  }
  const rows = $("unitsList").querySelectorAll(".slot-row[data-slot]");
  for (const row of rows) {
    row.classList.toggle("slot-playing", Number(row.dataset.slot) === activeUnitSlot);
  }
}

function renderUnitsList() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const usage = computeUnitUsage(bank);
  const listEl = $("unitsList");
  const isMmt = dev === "mmt8";

  $("unitsHeading").innerHTML = `${isMmt ? "Parts" : "Patterns"} <span id="unitsCount" class="count-pill">${countOccupied(bank.units)}</span>`;

  const filter = $("unitFilter").value;
  const query = $("unitSearch").value.trim().toLowerCase();
  const sel = ui.selection[dev];

  listEl.innerHTML = "";
  let shown = 0;

  for (let i = 0; i < 100; i++) {
    const unit = bank.units[i];
    const usedInfo = usage.get(i);
    if (!unit && filter !== "slots") continue;
    if (filter === "used" && !usedInfo) continue;
    if (filter === "unused" && usedInfo) continue;

    const slotStr = formatSlot(i);
    const title = unit
      ? isMmt
        ? unit.name.trim() || "(unnamed part)"
        : unit.label || unit.usedDrums.slice(0, 4).map((d) => HR16_DRUMS[d]).join(", ") || "(empty beats)"
      : "Empty slot";

    if (query) {
      const hay = `${slotStr} p${slotStr} ${title}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    shown++;
    const isSel = sel.kind === "unit" && sel.slot === i;
    const row = document.createElement("div");
    row.className = `slot-row ${unit ? "" : "empty-slot"} ${isSel ? "selected" : ""}`;
    row.dataset.slot = String(i);
    row.draggable = Boolean(unit);

    // Drag & Drop to move/swap slots
    row.addEventListener("dragstart", (e) => {
      if (!unit) return;
      ui.dragState = { kind: "unit", fromSlot: i };
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", `unit:${i}`);
    });
    row.addEventListener("dragend", () => {
      ui.dragState = null;
      row.classList.remove("dragging");
    });
    row.addEventListener("dragover", (e) => {
      if (ui.dragState && ui.dragState.kind === "unit" && ui.dragState.fromSlot !== i) {
        e.preventDefault();
        row.classList.add("drag-over");
      }
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      if (ui.dragState && ui.dragState.kind === "unit" && ui.dragState.fromSlot !== i) {
        performMoveUnit(ui.dragState.fromSlot, i);
      }
    });

    if (!unit) {
      row.innerHTML = `<span class="slot-num ${isMmt ? "" : "hr"}">${slotStr}</span><span class="slot-title muted">— empty —</span>`;
      listEl.append(row);
      continue;
    }

    row.addEventListener("click", () => {
      if (ui.selection[dev].kind !== "unit" || ui.selection[dev].slot !== i) {
        ui.inspectView.trackMask = 0xff;
      }
      ui.selection[dev] = { kind: "unit", slot: i };
      renderUnitsList();
      renderSongsList();
      renderDetailPane();
    });

    const statsText = isMmt
      ? (() => {
          const st = getMmt8PartStats(unit);
          return `${unit.beats}b · ${st.counts.note}n${st.activeChannels.length ? ` · ch ${st.activeChannels.join(",")}` : ""}`;
        })()
      : `${unit.beats}b · ${unit.hits.length} hits · ${unit.usedDrums.length}d`;

    const usageTag = usedInfo
      ? `<span class="tag" title="Used in ${usedInfo.stepCount} song step(s)">S${usedInfo.songs.slice(0, 3).map(formatSlot).join(",")}</span>`
      : `<span class="tag unused">unused</span>`;

    const playKey = `${dev}:unit:${i}`;
    const isPlaying = audio.playing && ui.playingKey === playKey;

    row.innerHTML = `
      <span class="slot-num ${isMmt ? "" : "hr"}">${slotStr}</span>
      <div class="slot-main">
        <div class="slot-title"></div>
        <div class="slot-sub"><span>${statsText}</span>${usageTag}</div>
      </div>
      <div class="slot-hover-actions">
        <button class="icon-btn btn-play" title="${isPlaying ? "Stop" : "Preview"}">${isPlaying ? "■" : "▶"}</button>
        <button class="icon-btn btn-move" title="Move or swap to another slot #">#</button>
        <button class="icon-btn danger btn-del" title="Delete">×</button>
      </div>
    `;
    row.querySelector(".slot-title").textContent = title;
    row.querySelector(".btn-play").addEventListener("click", (e) => {
      e.stopPropagation();
      const mask = isMmt && sel.kind === "unit" && sel.slot === i ? (ui.inspectView.trackMask ?? 0xff) : 0xff;
      togglePlayUnit(dev, i, mask);
    });
    row.querySelector(".btn-move").addEventListener("click", (e) => {
      e.stopPropagation();
      openSlotPicker("unit", i);
    });
    row.querySelector(".btn-del").addEventListener("click", (e) => {
      e.stopPropagation();
      deleteUnitSlot(dev, i);
    });

    listEl.append(row);
  }

  if (!shown) {
    listEl.innerHTML = `<div class="empty-pane">No ${isMmt ? "parts" : "patterns"} match. Open a .syx file or receive via MIDI.</div>`;
  } else {
    updatePlayingUnitHighlight();
  }
}

function renderSongsList() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const isMmt = dev === "mmt8";
  const showEmpty = $("chkEmptySongs").checked;
  const sel = ui.selection[dev];
  const listEl = $("songsList");

  $("songsCount").textContent = String(countOccupied(bank.songs));
  listEl.innerHTML = "";
  let shown = 0;

  for (let i = 0; i < 100; i++) {
    const song = bank.songs[i];
    if (!song && !showEmpty) continue;
    shown++;

    const slotStr = formatSlot(i);
    const isSel = sel.kind === "song" && sel.slot === i;
    const row = document.createElement("div");
    row.className = `slot-row ${song ? "" : "empty-slot"} ${isSel ? "selected" : ""}`;
    row.draggable = Boolean(song);

    row.addEventListener("dragstart", (e) => {
      if (!song) return;
      ui.dragState = { kind: "song", fromSlot: i };
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", `song:${i}`);
    });
    row.addEventListener("dragend", () => {
      ui.dragState = null;
      row.classList.remove("dragging");
    });
    row.addEventListener("dragover", (e) => {
      if (ui.dragState && ui.dragState.kind === "song" && ui.dragState.fromSlot !== i) {
        e.preventDefault();
        row.classList.add("drag-over");
      }
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      if (ui.dragState && ui.dragState.kind === "song" && ui.dragState.fromSlot !== i) {
        const from = ui.dragState.fromSlot;
        if (store.moveOrSwapSong(dev, from, i)) {
          if (ui.selection[dev].kind === "song" && ui.selection[dev].slot === from) {
            ui.selection[dev].slot = i;
          }
          showToast(`Moved Song ${formatSlot(from)} → ${formatSlot(i)}`);
        }
      }
    });

    if (!song) {
      row.innerHTML = `<span class="slot-num song">${slotStr}</span><span class="slot-title muted">— empty —</span>`;
      row.addEventListener("click", () => {
        const created = store.createSong(dev, i);
        if (created >= 0) {
          ui.selection[dev] = { kind: "song", slot: created };
          renderAll();
        }
      });
      listEl.append(row);
      continue;
    }

    row.addEventListener("click", () => {
      ui.selection[dev] = { kind: "song", slot: i };
      renderUnitsList();
      renderSongsList();
      renderDetailPane();
    });

    const baseTempo = !isMmt && bank.info ? bank.info.tempo : 120;
    const analysis = isMmt
      ? analyzeMmt8Song(song, bank.units)
      : analyzeHr16Song(song, bank.units, baseTempo);
    const missing = isMmt ? analysis.missingParts.length : analysis.missingPatterns.length;
    const title = isMmt
      ? song.name.trim() || `Song ${slotStr}`
      : song.label || `Song ${slotStr}`;
    const sub = isMmt
      ? `${song.steps.length} st · ${formatDuration(analysis.seconds)} · ${song.tempo} bpm`
      : `${analysis.patternSteps} pat · ${formatDuration(analysis.seconds)}`;

    const playKey = `${dev}:song:${i}`;
    const isPlaying = audio.playing && ui.playingKey === playKey;

    row.innerHTML = `
      <span class="slot-num song">${slotStr}</span>
      <div class="slot-main">
        <div class="slot-title"></div>
        <div class="slot-sub">
          <span>${sub}</span>
          ${missing ? `<span class="tag warn">⚠ ${missing} empty</span>` : ""}
        </div>
      </div>
      <div class="slot-hover-actions">
        <button class="icon-btn btn-play" title="${isPlaying ? "Stop" : "Preview"}">${isPlaying ? "■" : "▶"}</button>
        <button class="icon-btn btn-move" title="Move or swap song slot">#</button>
        <button class="icon-btn danger btn-del" title="Delete song">×</button>
      </div>
    `;
    row.querySelector(".slot-title").textContent = title;
    row.querySelector(".btn-play").addEventListener("click", (e) => {
      e.stopPropagation();
      togglePlaySong(dev, i);
    });
    row.querySelector(".btn-move").addEventListener("click", (e) => {
      e.stopPropagation();
      openSlotPicker("song", i);
    });
    row.querySelector(".btn-del").addEventListener("click", (e) => {
      e.stopPropagation();
      deleteSongSlot(dev, i);
    });

    listEl.append(row);
  }

  if (!shown) {
    listEl.innerHTML = `<div class="empty-pane">No songs yet. Click <strong>+ New</strong> to create one.</div>`;
  }
}

function renderDetailPane() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const sel = ui.selection[dev];
  if (sel.kind === "unit" && !bank.units[sel.slot]) {
    ui.selection[dev] = { kind: null, slot: -1 };
  } else if (sel.kind === "song" && !bank.songs[sel.slot]) {
    ui.selection[dev] = { kind: null, slot: -1 };
  }
  const pane = $("detailPane");

  if (sel.kind === "unit" && bank.units[sel.slot]) {
    const usage = computeUnitUsage(bank).get(sel.slot);
    const playKey = `${dev}:unit:${sel.slot}`;
    const isPlaying = audio.playing && ui.playingKey === playKey;

    if (dev === "mmt8") {
      renderMmt8PartInspector(pane, {
        slot: sel.slot,
        part: bank.units[sel.slot],
        usage,
        previewTempo: ui.previewTempo,
        isPlaying,
        viewState: ui.inspectView,
        onTempoChange: (bpm) => {
          ui.previewTempo = bpm;
          renderDetailPane();
        },
        onPlayToggle: (s, mask) => togglePlayUnit("mmt8", s, mask),
        onTrackMaskChange: (s, mask) => {
          if (audio.playing && ui.playingKey === `mmt8:unit:${s}`) {
            audio.setTrackMask(mask);
          }
        },
        onExportMidi: (s) => openMidiExportModal("mmt8", s),
        onRename: (s, name) => {
          store.renameMmt8Part(s, name);
          showToast(`Renamed Part ${formatSlot(s)}`);
        },
        onChannelChange: (s, t, ch) => {
          store.setMmt8PartChannel(s, t, ch);
          showToast(`Part ${formatSlot(s)} Track ${t} → ${ch ? `Ch ${ch}` : "Own"}`);
        },
        onMoveToSlot: (s) => openSlotPicker("unit", s),
        onDuplicate: (s) => {
          const dest = store.duplicateUnit("mmt8", s);
          if (dest >= 0) {
            ui.selection.mmt8 = { kind: "unit", slot: dest };
            showToast(`Duplicated Part ${formatSlot(s)} → ${formatSlot(dest)}`);
          } else showToast("No free part slots left.", true);
        },
        onDelete: (s) => deleteUnitSlot("mmt8", s),
        onJumpToSong: (songSlot) => {
          ui.selection.mmt8 = { kind: "song", slot: songSlot };
          renderAll();
        },
      });
    } else {
      renderHr16PatternInspector(pane, {
        slot: sel.slot,
        pattern: bank.units[sel.slot],
        isB: bank.info?.isB || false,
        usage,
        previewTempo: ui.previewTempo,
        isPlaying,
        viewState: ui.inspectView,
        onTempoChange: (bpm) => {
          ui.previewTempo = bpm;
          renderDetailPane();
        },
        onPlayToggle: (s) => togglePlayUnit("hr16", s),
        onExportMidi: (s) => openMidiExportModal("hr16", s),
        onLabelChange: (s, label) => store.setHr16Label("unit", s, label),
        onMoveToSlot: (s) => openSlotPicker("unit", s),
        onDuplicate: (s) => {
          const dest = store.duplicateUnit("hr16", s);
          if (dest >= 0) {
            ui.selection.hr16 = { kind: "unit", slot: dest };
            showToast(`Duplicated Pattern ${formatSlot(s)} → ${formatSlot(dest)}`);
          } else showToast("No free pattern slots left.", true);
        },
        onDelete: (s) => deleteUnitSlot("hr16", s),
        onJumpToSong: (songSlot) => {
          ui.selection.hr16 = { kind: "song", slot: songSlot };
          renderAll();
        },
      });
    }
    return;
  }

  if (sel.kind === "song" && bank.songs[sel.slot]) {
    const playKey = `${dev}:song:${sel.slot}`;
    const isPlaying = audio.playing && ui.playingKey === playKey;
    const playingStep = isPlaying ? audio.getCurrentStep() : null;

    if (dev === "mmt8") {
      renderMmt8SongEditor(pane, {
        slot: sel.slot,
        song: bank.songs[sel.slot],
        parts: bank.units,
        isPlaying,
        playingStep,
        onPlayToggle: (s) => togglePlaySong("mmt8", s),
        onPrevStep: () => audio.prevStep(),
        onNextStep: () => audio.nextStep(),
        onPlayFromStep: (s, stepIdx) => playSongFromStep("mmt8", s, stepIdx),
        onUpdateSong: (s, fn) => store.updateSong("mmt8", s, fn),
        onReplacePart: (oldP, newP, scopeSong) => {
          const n = store.replaceUnitInSongs("mmt8", oldP, newP, scopeSong);
          showToast(
            n
              ? `Updated ${n} step${n === 1 ? "" : "s"}: P${formatSlot(oldP)} → P${formatSlot(newP)}`
              : "No matching steps found."
          );
        },
        onMoveToSlot: (s) => openSlotPicker("song", s),
        onDuplicate: (s) => {
          const dest = store.duplicateSong("mmt8", s);
          if (dest >= 0) {
            ui.selection.mmt8 = { kind: "song", slot: dest };
            showToast(`Duplicated Song ${formatSlot(s)} → ${formatSlot(dest)}`);
          } else showToast("No free song slots left.", true);
        },
        onDelete: (s) => deleteSongSlot("mmt8", s),
        onInspectPart: (p) => {
          if (bank.units[p]) {
            ui.selection.mmt8 = { kind: "unit", slot: p };
            renderAll();
          }
        },
      });
    } else {
      renderHr16SongEditor(pane, {
        slot: sel.slot,
        song: bank.songs[sel.slot],
        patterns: bank.units,
        baseTempo: bank.info?.tempo || 120,
        isPlaying,
        playingStep,
        onPlayToggle: (s) => togglePlaySong("hr16", s),
        onPrevStep: () => audio.prevStep(),
        onNextStep: () => audio.nextStep(),
        onPlayFromStep: (s, stepIdx) => playSongFromStep("hr16", s, stepIdx),
        onUpdateSong: (s, fn) => store.updateSong("hr16", s, fn),
        onLabelChange: (s, label) => store.setHr16Label("song", s, label),
        onReplacePattern: (oldP, newP, scopeSong) => {
          const n = store.replaceUnitInSongs("hr16", oldP, newP, scopeSong);
          showToast(
            n
              ? `Updated ${n} step${n === 1 ? "" : "s"}: P${formatSlot(oldP)} → P${formatSlot(newP)}`
              : "No matching steps found."
          );
        },
        onMoveToSlot: (s) => openSlotPicker("song", s),
        onDuplicate: (s) => {
          const dest = store.duplicateSong("hr16", s);
          if (dest >= 0) {
            ui.selection.hr16 = { kind: "song", slot: dest };
            showToast(`Duplicated Song ${formatSlot(s)} → ${formatSlot(dest)}`);
          } else showToast("No free song slots left.", true);
        },
        onDelete: (s) => deleteSongSlot("hr16", s),
        onInspectPattern: (p) => {
          if (bank.units[p]) {
            ui.selection.hr16 = { kind: "unit", slot: p };
            renderAll();
          }
        },
      });
    }
    return;
  }

  // Empty / Welcome State
  const isMmt = dev === "mmt8";
  pane.innerHTML = `
    <div class="welcome-pane">
      <h3>${isMmt ? "Alesis MMT-8 Sequencer" : "Alesis HR-16 / HR-16:B Drum Machine"}</h3>
      <p>
        Drop a <strong>.syx</strong> dump or cassette <strong>.wav</strong> recording anywhere, click
        <strong>Open .syx / .wav</strong>, or receive directly over <strong>MIDI I/O</strong>. Select any
        ${isMmt ? "part" : "pattern"} to inspect its ${isMmt ? "MIDI notes &amp; tracks" : "drum grid &amp; kit"},
        or select a song to edit its steps.
      </p>
      <p>
        Drag slots to reorder/swap — song references update automatically. Open <strong>Sources</strong> to combine
        songs and ${isMmt ? "parts" : "patterns"} from multiple dumps!
      </p>
      <div class="welcome-actions">
        <button id="btnWelcomeOpen" class="btn btn-primary">Open .syx / .wav</button>
        <button id="btnWelcomeMidi" class="btn">Receive via MIDI</button>
        <button id="btnWelcomeDemo" class="btn">Load Sample Bank</button>
      </div>
    </div>
  `;
  pane.querySelector("#btnWelcomeOpen").addEventListener("click", () => $("fileInput").click());
  pane.querySelector("#btnWelcomeMidi").addEventListener("click", openMidiModal);
  pane.querySelector("#btnWelcomeDemo").addEventListener("click", () => loadDemoBank(dev));
}

/* ============================================================================
 * Sources / Combine Dumps Drawer
 * ============================================================================ */

function renderSourcesDrawer() {
  const dev = store.activeDevice;
  const listEl = $("sourcesList");
  $("chkReuseIdentical").checked = store.reuseIdenticalOnImport;

  const matching = store.sources.filter((s) => s.device === dev);
  const others = store.sources.filter((s) => s.device !== dev);

  listEl.innerHTML = "";
  if (!matching.length) {
    const otherNote = others.length
      ? ` (${others.length} ${others[0].device.toUpperCase()} dump${others.length === 1 ? "" : "s"} loaded on the other tab)`
      : "";
    listEl.innerHTML = `<div class="empty-pane">No ${dev.toUpperCase()} source dumps loaded yet${otherNote}.<br><br>Click <strong>+ Load .syx</strong> to stage dumps and import individual songs (with their ${dev === "mmt8" ? "parts" : "patterns"} auto-remapped!) or single slots.</div>`;
    return;
  }

  for (const src of matching) {
    const isMmt = src.device === "mmt8";
    const tab = ui.sourceTab.get(src.id) || (countOccupied(src.bank.songs) ? "songs" : "units");
    const card = document.createElement("div");
    card.className = "source-card";

    const pCount = countOccupied(src.bank.units);
    const sCount = countOccupied(src.bank.songs);

    const head = document.createElement("div");
    head.className = "source-card-head";
    head.innerHTML = `
      <div class="source-card-title">
        <span class="src-name"></span>
        <button class="icon-btn danger btn-rm" title="Remove from Sources">×</button>
      </div>
      <div class="hint-line">${pCount} ${isMmt ? "parts" : "patterns"} · ${sCount} songs${src.bank.hasRealHeader ? " · real header" : ""}</div>
      <div class="source-card-actions">
        <button class="btn btn-sm btn-tab-songs ${tab === "songs" ? "btn-accent" : ""}">Songs (${sCount})</button>
        <button class="btn btn-sm btn-tab-units ${tab === "units" ? "btn-accent" : ""}">${isMmt ? "Parts" : "Patterns"} (${pCount})</button>
        <button class="btn btn-sm btn-replace" title="Replace entire active workspace with this dump">Load All</button>
        ${src.bank.hasRealHeader ? `<button class="btn btn-sm btn-hdr" title="Adopt only this dump's hardware system header">Use Header</button>` : ""}
      </div>
    `;
    head.querySelector(".src-name").textContent = src.name;
    head.querySelector(".btn-rm").addEventListener("click", () => store.removeSourceDump(src.id));
    head.querySelector(".btn-tab-songs").addEventListener("click", () => {
      ui.sourceTab.set(src.id, "songs");
      renderSourcesDrawer();
    });
    head.querySelector(".btn-tab-units").addEventListener("click", () => {
      ui.sourceTab.set(src.id, "units");
      renderSourcesDrawer();
    });
    head.querySelector(".btn-replace").addEventListener("click", () => {
      const parsed = isMmt
        ? parseMmt8Image(buildMmt8Image({ header: src.bank.header, parts: src.bank.units, songs: src.bank.songs }))
        : parseHr16Image(buildHr16Image({ header: src.bank.header, patterns: src.bank.units, songs: src.bank.songs }));
      store.replaceBank(parsed, src.name);
      selectFirstItem(src.device);
      showToast(`Loaded "${src.name}" into workspace`);
    });
    head.querySelector(".btn-hdr")?.addEventListener("click", () => {
      store.adoptHeader(src.device, src.bank.header, src.name);
      showToast(`Adopted hardware header from "${src.name}"`);
    });

    const itemsEl = document.createElement("div");
    itemsEl.className = "source-items";

    if (tab === "songs") {
      let any = false;
      for (let i = 0; i < 100; i++) {
        const song = src.bank.songs[i];
        if (!song) continue;
        any = true;
        const row = document.createElement("div");
        row.className = "source-item";
        const label = isMmt ? song.name.trim() || `Song ${formatSlot(i)}` : `Song ${formatSlot(i)}`;
        row.innerHTML = `
          <span class="slot-num song">${formatSlot(i)}</span>
          <span class="source-item-info"></span>
          <button class="icon-btn btn-aud" title="Preview">▶</button>
          <button class="btn btn-sm btn-accent btn-imp-full" title="Import song AND all referenced ${isMmt ? "parts" : "patterns"}, auto-remapping steps">+ Song &amp; ${isMmt ? "Parts" : "Pats"}</button>
          <button class="btn btn-sm btn-imp-only" title="Import song steps only">+ Only</button>
        `;
        row.querySelector(".source-item-info").textContent = `${label} (${song.steps.length} st)`;
        row.querySelector(".btn-aud").addEventListener("click", async () => {
          if (!(await ensureMidiPlaybackReady())) return;
          ui.playingKey = `src:${src.id}:song:${i}`;
          if (isMmt) audio.playMmt8Song(song, src.bank.units, `Src S${formatSlot(i)}`);
          else {
            audio.playHr16Song(song, src.bank.units, {
              baseTempo: src.bank.info?.tempo || 120,
              label: `Src S${formatSlot(i)}`,
              midiChannel: src.bank.header[0xc8] & 0x0f,
              drumNotes: getHr16MidiNotes(src.bank.header),
            });
          }
          renderStatusStrip();
        });
        row.querySelector(".btn-imp-full").addEventListener("click", () => {
          const res = store.importSongFromSource(src.id, i, { includeUnits: true });
          if (!res.ok) return showToast(res.error, true);
          ui.selection[src.device] = { kind: "song", slot: res.destSongSlot };
          const unitWord = isMmt ? "part" : "pattern";
          showToast(
            `Imported Song → S${formatSlot(res.destSongSlot)} (+${res.copiedUnits} ${unitWord}${res.copiedUnits === 1 ? "" : "s"}${res.reusedUnits ? `, ${res.reusedUnits} reused` : ""})`
          );
        });
        row.querySelector(".btn-imp-only").addEventListener("click", () => {
          const res = store.importSongFromSource(src.id, i, { includeUnits: false });
          if (!res.ok) return showToast(res.error, true);
          ui.selection[src.device] = { kind: "song", slot: res.destSongSlot };
          showToast(`Imported Song steps only → S${formatSlot(res.destSongSlot)}`);
        });
        itemsEl.append(row);
      }
      if (!any) itemsEl.innerHTML = `<div class="hint-line">No songs in this dump.</div>`;
    } else {
      let any = false;
      for (let i = 0; i < 100; i++) {
        const u = src.bank.units[i];
        if (!u) continue;
        any = true;
        const row = document.createElement("div");
        row.className = "source-item";
        const label = isMmt
          ? `${u.name.trim() || "(unnamed)"} (${u.beats}b)`
          : `${u.beats}b, ${u.hits.length} hits`;
        row.innerHTML = `
          <span class="slot-num ${isMmt ? "" : "hr"}">${formatSlot(i)}</span>
          <span class="source-item-info"></span>
          <button class="icon-btn btn-aud" title="Preview">▶</button>
          <button class="btn btn-sm btn-accent btn-imp" title="Import into next free slot">+ Import</button>
        `;
        row.querySelector(".source-item-info").textContent = label;
        row.querySelector(".btn-aud").addEventListener("click", async () => {
          if (!(await ensureMidiPlaybackReady())) return;
          ui.playingKey = `src:${src.id}:unit:${i}`;
          if (isMmt) audio.playMmt8Part(u, { tempo: ui.previewTempo, label: `Src P${formatSlot(i)}` });
          else {
            audio.playHr16Pattern(u, {
              tempo: ui.previewTempo,
              label: `Src P${formatSlot(i)}`,
              midiChannel: src.bank.header[0xc8] & 0x0f,
              drumNotes: getHr16MidiNotes(src.bank.header),
            });
          }
          renderStatusStrip();
        });
        row.querySelector(".btn-imp").addEventListener("click", () => {
          const res = store.importUnitFromSource(src.id, i);
          if (!res) return showToast("No free slots left in workspace.", true);
          ui.selection[src.device] = { kind: "unit", slot: res.slot };
          showToast(`Imported ${isMmt ? "Part" : "Pattern"} ${formatSlot(i)} → slot ${formatSlot(res.slot)}`);
        });
        itemsEl.append(row);
      }
      if (!any) itemsEl.innerHTML = `<div class="hint-line">No ${isMmt ? "parts" : "patterns"} in this dump.</div>`;
    }

    card.append(head, itemsEl);
    listEl.append(card);
  }
}

/* ============================================================================
 * Actions & Helpers
 * ============================================================================ */

function selectFirstItem(dev) {
  const bank = store.banks[dev];
  const firstSong = bank.songs.findIndex(Boolean);
  const firstUnit = bank.units.findIndex(Boolean);
  if (firstUnit >= 0) ui.selection[dev] = { kind: "unit", slot: firstUnit };
  else if (firstSong >= 0) ui.selection[dev] = { kind: "song", slot: firstSong };
  else ui.selection[dev] = { kind: null, slot: -1 };
}

function performMoveUnit(fromSlot, toSlot) {
  const dev = store.activeDevice;
  const res = store.moveOrSwapUnit(dev, fromSlot, toSlot);
  if (!res.moved) return;
  if (ui.selection[dev].kind === "unit" && ui.selection[dev].slot === fromSlot) {
    ui.selection[dev].slot = toSlot;
  }
  const verb = res.swapped ? "Swapped" : "Moved";
  const word = dev === "mmt8" ? "Part" : "Pattern";
  const refMsg = res.updatedSteps ? ` (updated ${res.updatedSteps} song step${res.updatedSteps === 1 ? "" : "s"})` : "";
  showToast(`${verb} ${word} ${formatSlot(fromSlot)} ↔ ${formatSlot(toSlot)}${refMsg}`);
}

function deleteUnitSlot(dev, slot) {
  const bank = store.getBank(dev);
  const usage = computeUnitUsage(bank).get(slot);
  const word = dev === "mmt8" ? "Part" : "Pattern";
  if (usage && usage.songs.length) {
    const ok = confirm(
      `${word} ${formatSlot(slot)} is used by ${usage.songs.map((s) => `Song ${formatSlot(s)}`).join(", ")}. Delete anyway?`
    );
    if (!ok) return;
  }
  store.deleteUnits(dev, [slot]);
  if (ui.selection[dev].kind === "unit" && ui.selection[dev].slot === slot) {
    ui.selection[dev] = { kind: null, slot: -1 };
  }
  showToast(`Deleted ${word} ${formatSlot(slot)}`);
}

function deleteSongSlot(dev, slot) {
  store.deleteSongs(dev, [slot]);
  if (ui.selection[dev].kind === "song" && ui.selection[dev].slot === slot) {
    ui.selection[dev] = { kind: null, slot: -1 };
  }
  showToast(`Deleted Song ${formatSlot(slot)}`);
}

function openSlotPicker(kind, fromSlot) {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const arr = kind === "song" ? bank.songs : bank.units;
  const word = kind === "song" ? "Song" : dev === "mmt8" ? "Part" : "Pattern";

  $("slotModalTitle").textContent = `Move ${word} ${formatSlot(fromSlot)} to Slot`;
  $("slotModalHint").textContent =
    kind === "unit" && store.autoFixSongs
      ? "Click any slot 00–99 (occupied slots swap; song references update automatically)."
      : "Click any slot 00–99 (occupied slots swap).";

  const grid = $("slotGrid");
  grid.innerHTML = "";
  for (let i = 0; i < 100; i++) {
    const btn = document.createElement("button");
    btn.className = `slot-cell ${arr[i] ? "occupied" : ""} ${i === fromSlot ? "current" : ""}`;
    btn.textContent = formatSlot(i);
    if (arr[i]) {
      btn.title =
        kind === "song"
          ? dev === "mmt8"
            ? arr[i].name.trim()
            : `Song ${formatSlot(i)} (${arr[i].steps.length} steps)`
          : dev === "mmt8"
            ? arr[i].name.trim()
            : `Pattern ${formatSlot(i)} (${arr[i].beats} beats)`;
    }
    btn.addEventListener("click", () => {
      $("slotModal").close();
      if (i === fromSlot) return;
      if (kind === "unit") performMoveUnit(fromSlot, i);
      else {
        store.moveOrSwapSong(dev, fromSlot, i);
        if (ui.selection[dev].kind === "song" && ui.selection[dev].slot === fromSlot) {
          ui.selection[dev].slot = i;
        }
        showToast(`Moved Song ${formatSlot(fromSlot)} ↔ ${formatSlot(i)}`);
      }
    });
    grid.append(btn);
  }
  $("slotModal").showModal();
}

/* ============================================================================
 * Audio Preview
 * ============================================================================ */

async function togglePlayUnit(dev, slot, trackMask = 0xff) {
  const key = `${dev}:unit:${slot}`;
  if (audio.playing && ui.playingKey === key) {
    audio.stop();
    return;
  }
  const bank = store.banks[dev];
  const u = bank.units[slot];
  if (!u) return;
  if (!(await ensureMidiPlaybackReady())) return;
  ui.playingKey = key;
  if (dev === "mmt8") {
    audio.playMmt8Part(u, { tempo: ui.previewTempo, trackMask, label: `P${formatSlot(slot)}` });
  } else {
    audio.playHr16Pattern(u, {
      tempo: ui.previewTempo,
      label: `P${formatSlot(slot)}`,
      midiChannel: bank.header[0xc8] & 0x0f,
      drumNotes: getHr16MidiNotes(bank.header),
    });
  }
  renderAll();
}

function togglePlaySong(dev, slot) {
  const key = `${dev}:song:${slot}`;
  if (audio.playing && ui.playingKey === key) {
    audio.stop();
    return;
  }
  playSongFromStep(dev, slot, 0);
}

async function playSongFromStep(dev, slot, startStepIdx = 0) {
  const key = `${dev}:song:${slot}`;
  if (audio.playing && ui.playingKey === key) {
    audio.seekToStep(startStepIdx);
    return;
  }
  const bank = store.banks[dev];
  const song = bank.songs[slot];
  if (!song) return;
  if (!(await ensureMidiPlaybackReady())) return;
  ui.playingKey = key;
  if (dev === "mmt8") {
    audio.playMmt8Song(song, bank.units, `S${formatSlot(slot)}`, { startStepIdx });
  } else {
    audio.playHr16Song(song, bank.units, {
      baseTempo: bank.info?.tempo || 120,
      label: `S${formatSlot(slot)}`,
      startStepIdx,
      midiChannel: bank.header[0xc8] & 0x0f,
      drumNotes: getHr16MidiNotes(bank.header),
    });
  }
  renderAll();
}

audio.onStateChange = (playing) => {
  if (!playing) ui.playingKey = null;
  renderAll();
};

audio.onStepChange = (step) => {
  renderAudioTransport();
  updatePlayingUnitHighlight();
  const dev = store.activeDevice;
  const sel = ui.selection[dev];
  if (sel.kind === "song" && ui.playingKey === `${dev}:song:${sel.slot}`) {
    updateSongPlayhead($("detailPane"), step);
  }
};

/* ============================================================================
 * File Open / Save & SysEx Ingestion
 * ============================================================================ */

function ingestSysexMessage(msg, sourceName, { forceSource = false } = {}) {
  const dev = detectDevice(msg);
  if (!dev) {
    showToast(`"${sourceName}": not an Alesis MMT-8 or HR-16 SysEx dump.`, true);
    return false;
  }
  let parsed;
  try {
    parsed = dev === "mmt8" ? parseMmt8Sysex(msg) : parseHr16Sysex(msg);
  } catch (e) {
    showToast(`Failed to parse "${sourceName}": ${e.message}`, true);
    return false;
  }

  const unitCount = countOccupied(dev === "mmt8" ? parsed.parts : parsed.patterns);
  const songCount = countOccupied(parsed.songs);

  if (!forceSource && store.isBankEmpty(dev)) {
    store.replaceBank(parsed, sourceName);
    selectFirstItem(dev);
    showToast(
      `Loaded ${dev.toUpperCase()} dump "${sourceName}" (${unitCount} ${dev === "mmt8" ? "parts" : "patterns"}, ${songCount} songs)`
    );
  } else {
    store.addSourceDump(parsed, sourceName);
    store.setActiveDevice(dev);
    ui.sourcesOpen = true;
    $("sourcesDrawer").classList.remove("hidden");
    showToast(
      `Added "${sourceName}" to Sources (${unitCount} ${dev === "mmt8" ? "parts" : "patterns"}, ${songCount} songs)`
    );
  }

  if (parsed.problems.length) {
    midi.log(`Warnings in ${sourceName}: ${parsed.problems.slice(0, 5).join("; ")}`);
  }
  return true;
}

let lastDecodedTape = null; // { sysex: Uint8Array, filename: string }

function isAudioFile(file, bytes) {
  // Check RIFF....WAVE header
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) {
    return true;
  }
  if (file.type && file.type.startsWith("audio/")) return true;
  return /\.(wav|wave|aif|aiff|flac|ogg|mp3|m4a|opus)$/i.test(file.name);
}

async function decodeAudioFileToTape(file, arrayBuffer) {
  // Prefer pure-JS uncompressed PCM WAV parser (fast & exact); fall back to Web Audio decodeAudioData
  try {
    const wav = parseWavPcm(arrayBuffer);
    return decodeTapeNeg(wav.neg, wav.sampleRate);
  } catch (wavErr) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw wavErr;
    const ctx = new AC();
    try {
      const audioBuf = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const neg = floatSamplesToNeg(audioBuf.getChannelData(0));
      return decodeTapeNeg(neg, audioBuf.sampleRate);
    } finally {
      ctx.close().catch(() => {});
    }
  }
}

async function openSyxFiles(fileList, { forceSource = false } = {}) {
  const files = [...fileList];
  if (!files.length) return;
  for (const file of files) {
    const arrayBuffer = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    if (isAudioFile(file, bytes)) {
      showToast(`Decoding tape recording "${file.name}"…`);
      await new Promise((r) => setTimeout(r, 15));
      try {
        const decoded = await decodeAudioFileToTape(file, arrayBuffer);
        const existingBank = store.banks[decoded.device];
        const keepHeader = existingBank?.hasRealHeader ? existingBank.header : null;
        const syx = buildSysexFromTape(decoded, { header: keepHeader });
        const syxName = file.name.replace(/\.[^.]+$/, "") + ".syx";
        const report = formatTapeReport(decoded, file.name);
        midi.log(report);
        lastDecodedTape = { sysex: syx, filename: syxName };

        ingestSysexMessage(syx, syxName, { forceSource });

        const hasIssues =
          decoded.failed.length > 0 || decoded.missing.length > 0 || decoded.warnings.length > 0;
        if (hasIssues) {
          $("tapeReportTitle").textContent = `Tape Read Report — ${file.name}`;
          $("tapeReportBody").textContent = report;
          $("tapeReportModal").showModal();
        } else {
          showToast(
            `Decoded ${decoded.device.toUpperCase()} tape "${file.name}" (${decoded.goodCount}/200 OK, ${decoded.usedCount} non-empty, ${Math.round(decoded.bit0Hz)} Hz)`
          );
        }
      } catch (e) {
        showToast(`Tape decode failed for "${file.name}": ${e.message}`, true);
        midi.log(`Tape decode failed (${file.name}): ${e.message}`);
      }
      continue;
    }

    const { messages } = parseSyxMessages(bytes);
    if (!messages.length) {
      showToast(`"${file.name}" contains no valid SysEx (F0…F7) messages.`, true);
      continue;
    }
    let loaded = 0;
    for (let i = 0; i < messages.length; i++) {
      const label = messages.length > 1 ? `${file.name} #${i + 1}` : file.name;
      if (ingestSysexMessage(messages[i], label, { forceSource })) loaded++;
    }
    if (!loaded) {
      showToast(`No MMT-8 or HR-16 dumps found in "${file.name}".`, true);
    }
  }
  renderAll();
}

function buildActiveSysex() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  return dev === "mmt8"
    ? buildMmt8Sysex({ header: bank.header, parts: bank.units, songs: bank.songs })
    : buildHr16Sysex({ header: bank.header, patterns: bank.units, songs: bank.songs });
}

function saveActiveSysex() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  let syx;
  try {
    syx = buildActiveSysex();
  } catch (e) {
    showToast(e.message, true);
    return;
  }
  const base = (bank.name || `${dev}-bank`).replace(/\.syx$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
  const filename = `${base}.syx`;
  downloadBytes(syx, filename, "application/octet-stream");
  showToast(`Saved ${filename} (${syx.length.toLocaleString()} bytes)`);
}

function downloadBytes(bytes, filename, mime = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/* ============================================================================
 * Export Part / Pattern as Standard MIDI File (.mid)
 * ============================================================================ */

const midiExportState = {
  device: "mmt8",
  slot: 0,
  selectedChannels: new Set(),
  selectedDrums: new Set(),
};

function populateHrChanSelect() {
  const sel = $("midiExportHrChan");
  if (sel.options.length === 16) return;
  sel.innerHTML = "";
  for (let c = 1; c <= 16; c++) {
    sel.add(new Option(`Ch ${c}${c === 10 ? " (GM Drums)" : ""}`, String(c)));
  }
}

function renderMidiExportChannels() {
  const bank = store.banks.mmt8;
  const part = bank.units[midiExportState.slot];
  if (!part) return;
  const trackMask = $("chkExpVisibleTracks").checked ? (ui.inspectView.trackMask ?? 0xff) : 0xff;
  const { channels, sysexCount } = analyzeMmt8PartChannels(part, trackMask);

  const grid = $("midiExportChanGrid");
  grid.innerHTML = "";

  if (!channels.length) {
    grid.innerHTML = `<span class="hint-line">No channel MIDI events in the selected tracks.</span>`;
  } else {
    for (const info of channels) {
      const checked = midiExportState.selectedChannels.has(info.channel);
      const lbl = document.createElement("label");
      lbl.className = `chan-chip ${checked ? "checked" : ""}`;
      lbl.innerHTML = `
        <input type="checkbox" ${checked ? "checked" : ""}>
        <span>Ch ${info.channel}</span>
        <span class="chan-chip-meta">${info.notes}n${info.events > info.notes ? `+${info.events - info.notes}` : ""}</span>
      `;
      lbl.querySelector("input").addEventListener("change", (e) => {
        if (e.target.checked) midiExportState.selectedChannels.add(info.channel);
        else midiExportState.selectedChannels.delete(info.channel);
        lbl.classList.toggle("checked", e.target.checked);
        updateMidiExportSummary();
      });
      grid.append(lbl);
    }
  }

  $("midiExportSyxWrap").classList.toggle("hidden", sysexCount === 0);
  if (sysexCount > 0) {
    $("lblExpSysEx").textContent = `Include embedded SysEx events (${sysexCount})`;
  }
  updateMidiExportSummary();
}

function renderMidiExportDrums() {
  const bank = store.banks.hr16;
  const pat = bank.units[midiExportState.slot];
  if (!pat) return;

  const grid = $("midiExportDrumGrid");
  grid.innerHTML = "";
  if (!pat.usedDrums.length) {
    grid.innerHTML = `<span class="hint-line">This pattern has no drum hits (exports empty beats).</span>`;
  } else {
    const hitCounts = new Map();
    for (const h of pat.hits) hitCounts.set(h.drum, (hitCounts.get(h.drum) || 0) + 1);
    for (const d of pat.usedDrums) {
      const checked = midiExportState.selectedDrums.has(d);
      const lbl = document.createElement("label");
      lbl.className = `chan-chip hr ${checked ? "checked" : ""}`;
      lbl.innerHTML = `
        <input type="checkbox" ${checked ? "checked" : ""}>
        <span>${HR16_DRUMS[d]}</span>
        <span class="chan-chip-meta">${hitCounts.get(d) || 0}</span>
      `;
      lbl.querySelector("input").addEventListener("change", (e) => {
        if (e.target.checked) midiExportState.selectedDrums.add(d);
        else midiExportState.selectedDrums.delete(d);
        lbl.classList.toggle("checked", e.target.checked);
        updateMidiExportSummary();
      });
      grid.append(lbl);
    }
  }
  updateMidiExportSummary();
}

function buildCurrentMidiExport() {
  const dev = midiExportState.device;
  const slot = midiExportState.slot;
  const bank = store.banks[dev];
  const tempo = Math.max(20, Math.min(250, Math.round(Number($("midiExportTempo").value) || 120)));

  if (dev === "mmt8") {
    const part = bank.units[slot];
    if (!part) return null;
    const trackMask = $("chkExpVisibleTracks").checked ? (ui.inspectView.trackMask ?? 0xff) : 0xff;
    return exportMmt8PartMidi(part, {
      slot,
      tempo,
      channels: midiExportState.selectedChannels,
      trackMask,
      includeSysEx: $("chkExpSysEx").checked,
    });
  }

  const pat = bank.units[slot];
  if (!pat) return null;
  const channel = Number($("midiExportHrChan").value) || 10;
  const useGm = $("midiExportHrNoteMap").value === "gm";
  const drumNotes = useGm
    ? hr16GmNotesForPattern(pat, bank.info?.isB || false)
    : getHr16MidiNotes(bank.header);
  return exportHr16PatternMidi(pat, {
    slot,
    tempo,
    channel,
    drumNotes,
    selectedDrums: midiExportState.selectedDrums,
  });
}

function updateMidiExportSummary() {
  const res = buildCurrentMidiExport();
  const sumEl = $("midiExportSummary");
  if (!res) {
    sumEl.textContent = "";
    return;
  }
  if (midiExportState.device === "mmt8") {
    sumEl.textContent = `${res.filename} · ${res.noteCount} note${res.noteCount === 1 ? "" : "s"} (${res.eventCount} events) across ${res.trackCount} track${res.trackCount === 1 ? "" : "s"}`;
  } else {
    const ch = Number($("midiExportHrChan").value) || 10;
    sumEl.textContent = `${res.filename} · ${res.noteCount} hit${res.noteCount === 1 ? "" : "s"} on Ch ${ch}`;
  }
}

function openMidiExportModal(dev, slot) {
  const bank = store.banks[dev];
  const unit = bank.units[slot];
  if (!unit) return;

  midiExportState.device = dev;
  midiExportState.slot = slot;

  const isMmt = dev === "mmt8";
  const label = isMmt
    ? `Part ${formatSlot(slot)}${unit.name.trim() ? ` — ${unit.name.trim()}` : ""}`
    : `Pattern ${formatSlot(slot)}${unit.label ? ` — ${unit.label}` : ""}`;
  $("midiExportTitle").textContent = `Export MIDI: ${label}`;
  $("midiExportTempo").value = String(ui.previewTempo || (isMmt ? 120 : bank.info?.tempo || 120));

  $("midiExportMmt8Opts").classList.toggle("hidden", !isMmt);
  $("midiExportHr16Opts").classList.toggle("hidden", isMmt);

  if (isMmt) {
    $("chkExpVisibleTracks").checked = false;
    $("chkExpSysEx").checked = true;
    const { channels } = analyzeMmt8PartChannels(unit, 0xff);
    midiExportState.selectedChannels = new Set(channels.map((c) => c.channel));
    renderMidiExportChannels();
  } else {
    populateHrChanSelect();
    const hdrCh = (bank.header[0xc8] & 0x0f) + 1;
    $("midiExportHrChan").value = String(hdrCh);
    $("midiExportHrNoteMap").value = "header";
    midiExportState.selectedDrums = new Set(unit.usedDrums);
    renderMidiExportDrums();
  }

  $("midiExportModal").showModal();
}

/* ============================================================================
 * Web MIDI Modal Wiring
 * ============================================================================ */

function refreshMidiPorts() {
  const inSel = $("midiInSel");
  const outSel = $("midiOutSel");
  const wantIn = inSel.value || loadPref("mmhr.midiIn");
  const wantOut = outSel.value || loadPref("mmhr.midiOut");

  const inputs = midi.getInputs();
  const outputs = midi.getOutputs();

  inSel.innerHTML = "";
  for (const p of inputs) inSel.add(new Option(p.manufacturer ? `${p.name} (${p.manufacturer})` : p.name, p.id));
  if (!inputs.length) inSel.add(new Option("No MIDI inputs found", ""));
  else if (inputs.some((p) => p.id === wantIn)) inSel.value = wantIn;

  outSel.innerHTML = "";
  for (const p of outputs) outSel.add(new Option(p.manufacturer ? `${p.name} (${p.manufacturer})` : p.name, p.id));
  if (!outputs.length) outSel.add(new Option("No MIDI outputs found", ""));
  else if (outputs.some((p) => p.id === wantOut)) outSel.value = wantOut;

  syncMidiPlaybackPort();
  renderPlayOutChip();
  updateMidiUi();
}

function updateMidiUi() {
  const rx = midi.getRxStatus();
  const hasIn = Boolean(midi.access && $("midiInSel").value);
  const hasOut = Boolean(midi.access && $("midiOutSel").value);

  $("midiInSel").disabled = !hasIn || rx.listening;
  $("btnRxStart").disabled = !hasIn || rx.listening;
  $("btnRxStop").disabled = !rx.listening;
  $("midiOutSel").disabled = !hasOut || midi.sending;
  $("btnMidiSend").disabled = !hasOut || midi.sending;
  $("btnMidiAbort").disabled = !midi.sending;
  $("btnHrRequest").disabled = !hasOut || midi.sending;
  $("btnHrTest").disabled = !hasOut || midi.sending;

  const dev = store.activeDevice.toUpperCase();
  const estBytes = Math.ceil((store.measureBank(store.activeDevice) * 8) / 7) + 7;
  $("btnMidiSend").textContent = `Send ${dev} Bank (${estBytes.toLocaleString()} B)`;

  if (rx.listening) {
    $("midiRxStatus").textContent = rx.inFlightBytes
      ? `Receiving SysEx… ${rx.inFlightBytes.toLocaleString()} bytes so far`
      : `Listening on "${rx.inputName}"… (${rx.count} dump${rx.count === 1 ? "" : "s"} received)`;
  } else {
    $("midiRxStatus").textContent =
      "Not listening. Click Start Listening, then trigger MIDI Dump on your MMT-8 or HR-16.";
  }

  renderTopbar();
}

async function openMidiModal() {
  $("midiModal").showModal();
  if (!midi.access) {
    const ok = await midi.init();
    if (!ok && midi.error) {
      $("midiError").textContent = midi.error;
      $("midiError").classList.remove("hidden");
    } else {
      $("midiError").classList.add("hidden");
    }
  }
  refreshMidiPorts();
}

midi.onPortsChange = refreshMidiPorts;
midi.onRxProgress = updateMidiUi;
midi.onLog = (text) => {
  const log = $("midiLog");
  const ts = new Date().toLocaleTimeString([], { hour12: false });
  log.textContent += `[${ts}] ${text}\n`;
  log.scrollTop = log.scrollHeight;
};
midi.onSysexReceived = (msg, dev) => {
  if (!dev) return;
  const ts = new Date().toLocaleTimeString([], { hour12: false }).replace(/:/g, "");
  ingestSysexMessage(msg, `MIDI-${dev.toUpperCase()}-${ts}.syx`);
  renderAll();
};
midi.onSendProgress = ({ progress, text }) => {
  $("midiProgress").value = progress;
  $("midiSendStatus").textContent = text;
  updateMidiUi();
};

/* ============================================================================
 * Built-in Sample Bank (for immediate exploration without hardware files)
 * ============================================================================ */

function loadDemoBank(dev) {
  if (dev === "mmt8") {
    // Build a valid 3-part, 2-song MMT-8 demo memory image
    const makePart = (name, beats, chans, trackNotes) => {
      const hdr = new Uint8Array(0x2a);
      const bcd = parseInt(String(beats + 1), 16);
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
        const evs = trackNotes[t] || [];
        const bytes = [];
        let lastTick = -1;
        for (const [tick, note, vel, ch, dur] of evs) {
          if (tick !== lastTick) {
            bytes.push(0x80 | (note & 0x7f), tick & 0xff, tick >> 8, vel & 0x7f, ch & 0x0f, (dur >> 8) & 0x7f, dur & 0xff);
            lastTick = tick;
          } else {
            bytes.push(note & 0x7f, vel & 0x7f, ch & 0x0f, (dur >> 8) & 0x7f, dur & 0xff);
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
      for (const c of chunks) { full.set(c, pos); pos += c.length; }
      return full;
    };

    const parts = new Array(100).fill(null);
    parts[0] = {
      raw: makePart("INTRO ARP", 4, [1, 2, 0, 0, 0, 0, 0, 0], {
        1: [
          [0, 48, 100, 0, 44], [48, 55, 90, 0, 44], [96, 60, 100, 0, 44], [144, 64, 95, 0, 44],
          [192, 67, 105, 0, 44], [240, 64, 90, 0, 44], [288, 60, 95, 0, 44], [336, 55, 85, 0, 44],
        ],
        2: [[0, 36, 110, 1, 180], [192, 36, 100, 1, 180]],
      }),
    };
    parts[4] = {
      raw: makePart("VERSE GROOVE", 4, [1, 2, 10, 0, 0, 0, 0, 0], {
        1: [
          [0, 60, 95, 0, 90], [0, 64, 90, 0, 90], [0, 67, 88, 0, 90],
          [192, 57, 95, 0, 90], [192, 60, 90, 0, 90], [192, 64, 88, 0, 90],
        ],
        2: [[0, 36, 115, 1, 90], [96, 43, 100, 1, 80], [192, 33, 115, 1, 90], [288, 40, 100, 1, 80]],
        3: [[0, 36, 120, 9, 24], [96, 38, 115, 9, 24], [192, 36, 120, 9, 24], [288, 38, 115, 9, 24]],
      }),
    };
    parts[7] = {
      raw: makePart("CHORUS LIFT", 4, [1, 2, 10, 0, 0, 0, 0, 0], {
        1: [
          [0, 65, 105, 0, 180], [0, 69, 100, 0, 180], [0, 72, 100, 0, 180],
          [192, 67, 105, 0, 180], [192, 71, 100, 0, 180], [192, 74, 100, 0, 180],
        ],
        2: [[0, 41, 118, 1, 180], [192, 43, 118, 1, 180]],
        3: [
          [0, 36, 125, 9, 24], [48, 42, 95, 9, 18], [96, 38, 120, 9, 24], [144, 42, 95, 9, 18],
          [192, 36, 125, 9, 24], [240, 42, 95, 9, 18], [288, 38, 120, 9, 24], [336, 46, 105, 9, 30],
        ],
      }),
    };
    parts[12] = {
      raw: makePart("UNUSED SKETCH", 2, [1, 0, 0, 0, 0, 0, 0, 0], {
        1: [[0, 72, 90, 0, 48], [96, 76, 90, 0, 48]],
      }),
    };

    const songs = new Array(100).fill(null);
    songs[0] = {
      tempo: 118,
      name: "DEMO TRACK 1  ",
      steps: [
        { part: 0, mask: 0x01 },
        { part: 0, mask: 0x03 },
        { part: 4, mask: 0xff },
        { part: 4, mask: 0xff },
        { part: 7, mask: 0xff },
      ],
    };
    const syx = buildMmt8Sysex({ header: new Uint8Array(0x200), parts, songs });
    ingestSysexMessage(syx, "demo-mmt8.syx");
    renderAll();
    return;
  }

  // HR-16 Demo Bank
  const makePattern = (beats, hits) => {
    const defVoices = [0, 11, 23, 25, 26, 46, 45, 44, 20, 21, 19, 22, 28, 30, 31, 33];
    const body = [];
    const sorted = [...hits].sort((a, b) => a[0] - b[0]);
    let t = 0;
    const pushWait = (dt) => {
      while (dt > 0) {
        const c = Math.min(dt, 126);
        body.push(0x80 | c);
        dt -= c;
      }
    };
    for (const [tick, drum, dyn] of sorted) {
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
    const bcd = parseInt(String(beats + 1), 16);
    out[2] = bcd & 0xff;
    out[3] = bcd >> 8;
    for (let d = 0; d < 16; d++) {
      out[4 + 3 * d] = defVoices[d];
      out[5 + 3 * d] = 90;
      out[6 + 3 * d] = (3 << 5) | 16;
    }
    out.set(body, 0x34);
    return out;
  };

  const patterns = new Array(100).fill(null);
  patterns[0] = {
    raw: makePattern(4, [
      [0, 0, 7], [0, 2, 6], [48, 2, 4], [96, 1, 7], [96, 2, 6], [144, 2, 4],
      [192, 0, 7], [192, 2, 6], [240, 0, 5], [240, 2, 4], [288, 1, 7], [288, 2, 6], [336, 4, 6],
    ]),
  };
  patterns[3] = {
    raw: makePattern(4, [
      [0, 0, 7], [0, 13, 6], [96, 1, 7], [192, 8, 6], [216, 9, 6], [240, 10, 6],
      [264, 11, 7], [288, 1, 7], [312, 1, 6], [336, 0, 7], [360, 1, 7],
    ]),
  };
  patterns[9] = {
    raw: makePattern(2, [[0, 5, 7], [48, 2, 5], [96, 5, 7], [144, 2, 5]]),
  };
  const songs = new Array(100).fill(null);
  songs[0] = {
    steps: [
      { type: "tempo", bpm: 116 },
      { type: "pattern", pattern: 0 },
      { type: "pattern", pattern: 0 },
      { type: "pattern", pattern: 3 },
      { type: "pattern", pattern: 0 },
    ],
  };
  const syx = buildHr16Sysex({ header: createDefaultHr16Header(116), patterns, songs });
  ingestSysexMessage(syx, "demo-hr16.syx");
  renderAll();
}

/* ============================================================================
 * Event Listeners & Boot
 * ============================================================================ */

store.subscribe(() => renderAll());

$("tabMmt8").addEventListener("click", () => {
  audio.stop();
  store.setActiveDevice("mmt8");
});
$("tabHr16").addEventListener("click", () => {
  audio.stop();
  store.setActiveDevice("hr16");
});

$("btnOpenSyx").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", () => {
  openSyxFiles($("fileInput").files);
  $("fileInput").value = "";
});

$("btnAddSource").addEventListener("click", () => $("sourceFileInput").click());
$("sourceFileInput").addEventListener("change", () => {
  openSyxFiles($("sourceFileInput").files, { forceSource: true });
  $("sourceFileInput").value = "";
});

$("btnSaveSyx").addEventListener("click", saveActiveSysex);
$("btnUndo").addEventListener("click", () => store.undo());
$("btnRedo").addEventListener("click", () => store.redo());
$("btnStopAudio").addEventListener("click", () => audio.stop());
$("btnPrevStep").addEventListener("click", () => audio.prevStep());
$("btnNextStep").addEventListener("click", () => audio.nextStep());

const savedPlayOut = loadPref("mmhr.playOut");
if (savedPlayOut === "audio" || savedPlayOut === "midi" || savedPlayOut === "both") {
  audio.setOutputMode(savedPlayOut);
}
$("selPlayOut").addEventListener("change", async (e) => {
  const mode = e.target.value;
  audio.setOutputMode(mode);
  storePref("mmhr.playOut", mode);
  if (mode === "midi" || mode === "both") {
    const ok = await ensureMidiPlaybackReady();
    if (ok && audio.midiOutput) {
      showToast(`Playback routed to MIDI Out: ${audio.midiOutput.name}`);
    }
  } else {
    renderPlayOutChip();
  }
});

$("chkAutoFix").addEventListener("change", (e) => {
  store.autoFixSongs = e.target.checked;
});
$("chkReuseIdentical").addEventListener("change", (e) => {
  store.reuseIdenticalOnImport = e.target.checked;
});

$("btnSources").addEventListener("click", () => {
  ui.sourcesOpen = !ui.sourcesOpen;
  $("sourcesDrawer").classList.toggle("hidden", !ui.sourcesOpen);
  if (ui.sourcesOpen) renderSourcesDrawer();
});
$("btnCloseSources").addEventListener("click", () => {
  ui.sourcesOpen = false;
  $("sourcesDrawer").classList.add("hidden");
});

$("btnClearBank").addEventListener("click", () => {
  const dev = store.activeDevice;
  if (store.isBankEmpty(dev)) return;
  if (!confirm(`Clear all ${dev === "mmt8" ? "parts" : "patterns"} and songs in the ${dev.toUpperCase()} bank? (You can undo with Ctrl+Z.)`)) {
    return;
  }
  audio.stop();
  store.clearBank(dev);
  ui.selection[dev] = { kind: null, slot: -1 };
  showToast(`Cleared ${dev.toUpperCase()} workspace`);
});

// Unit Organizer controls
$("unitSearch").addEventListener("input", renderUnitsList);
$("unitFilter").addEventListener("change", renderUnitsList);
$("btnOptimizeUnits").addEventListener("click", () => {
  const dev = store.activeDevice;
  const word = dev === "mmt8" ? "part" : "pattern";
  const res = store.optimizeUnits(dev);
  if (!res.removedCount) {
    return showToast(`Already optimized — no duplicate ${word}s found.`);
  }
  const sel = ui.selection[dev];
  if (sel.kind === "unit" && res.mapping.has(sel.slot)) {
    sel.slot = res.mapping.get(sel.slot);
    renderAll();
  }
  showToast(
    `Optimized: removed ${res.removedCount} duplicate ${word}${res.removedCount === 1 ? "" : "s"} ` +
      `(saved ${res.bytesSaved.toLocaleString()} B, updated ${res.updatedSteps} song step${res.updatedSteps === 1 ? "" : "s"})`
  );
});
let compactTargetKind = "unit"; // "unit" | "song"

function updateCompactPreview() {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const count = countOccupied(compactTargetKind === "song" ? bank.songs : bank.units);
  const maxOffset = Math.max(0, 100 - count);
  const input = $("compactOffsetInput");
  const rawVal = Number(input.value);
  const start = Number.isFinite(rawVal) ? Math.floor(rawVal) : 0;
  const preview = $("compactPreview");
  const btn = $("btnCompactConfirm");
  const word =
    compactTargetKind === "song"
      ? count === 1 ? "song" : "songs"
      : dev === "mmt8"
        ? count === 1 ? "part" : "parts"
        : count === 1 ? "pattern" : "patterns";

  if (count === 0) {
    preview.textContent = `No occupied ${word} to compact.`;
    preview.className = "modal-hint compact-preview";
    btn.disabled = true;
    return;
  }
  if (start < 0 || start > maxOffset) {
    preview.textContent = `Offset must be between 00 and ${formatSlot(maxOffset)} to fit ${count} ${word}.`;
    preview.className = "modal-hint compact-preview err";
    btn.disabled = true;
    return;
  }
  const end = start + count - 1;
  const refNote =
    compactTargetKind === "unit" && store.autoFixSongs ? " (song references will update)" : "";
  preview.textContent = `${count} ${word} → slots ${formatSlot(start)}–${formatSlot(end)}${refNote}`;
  preview.className = "modal-hint compact-preview";
  btn.disabled = false;
}

function openCompactModal(kind) {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const count = countOccupied(kind === "song" ? bank.songs : bank.units);
  const word = kind === "song" ? "Songs" : dev === "mmt8" ? "Parts" : "Patterns";
  if (!count) {
    showToast(`No ${word.toLowerCase()} to compact.`);
    return;
  }
  compactTargetKind = kind;
  $("compactModalTitle").textContent = `Compact ${word}`;
  const input = $("compactOffsetInput");
  input.max = String(Math.max(0, 100 - count));
  input.value = "0";
  updateCompactPreview();
  $("compactModal").showModal();
  input.focus();
  input.select();
}

$("compactOffsetInput").addEventListener("input", updateCompactPreview);
document.querySelectorAll("[data-compact-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("compactOffsetInput").value = btn.dataset.compactPreset;
    updateCompactPreview();
  });
});

$("compactForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const dev = store.activeDevice;
  const offset = Math.floor(Number($("compactOffsetInput").value) || 0);
  if (compactTargetKind === "unit") {
    const res = store.compactUnits(dev, offset);
    if (!res.ok) return showToast(res.error, true);
    $("compactModal").close();
    if (!res.moved) {
      return showToast(`Already compacted starting at ${formatSlot(offset)}.`);
    }
    const sel = ui.selection[dev];
    if (sel.kind === "unit" && res.mapping.has(sel.slot)) {
      sel.slot = res.mapping.get(sel.slot);
      renderAll();
    }
    const word = dev === "mmt8" ? "parts" : "patterns";
    showToast(
      `Compacted ${res.moved} ${word} from ${formatSlot(offset)}${res.updatedSteps ? ` (updated ${res.updatedSteps} song steps)` : ""}`
    );
  } else {
    const res = store.compactSongs(dev, offset);
    if (!res.ok) return showToast(res.error, true);
    $("compactModal").close();
    if (!res.moved) {
      return showToast(`Songs already compacted starting at ${formatSlot(offset)}.`);
    }
    const sel = ui.selection[dev];
    if (sel.kind === "song" && res.mapping.has(sel.slot)) {
      sel.slot = res.mapping.get(sel.slot);
      renderAll();
    }
    showToast(`Compacted ${res.moved} song${res.moved === 1 ? "" : "s"} from ${formatSlot(offset)}`);
  }
});

$("btnCompactUnits").addEventListener("click", () => openCompactModal("unit"));
$("selSortUnits").addEventListener("change", (e) => {
  const crit = e.target.value;
  e.target.value = "";
  if (!crit) return;
  const dev = store.activeDevice;
  const res = store.sortUnits(dev, crit);
  showToast(
    res.moved
      ? `Sorted ${dev === "mmt8" ? "parts" : "patterns"} (${res.updatedSteps} song steps updated)`
      : "Already in that order."
  );
});
$("btnPruneUnused").addEventListener("click", () => {
  const dev = store.activeDevice;
  const bank = store.getBank(dev);
  const usage = computeUnitUsage(bank);
  let unused = 0;
  for (let i = 0; i < 100; i++) if (bank.units[i] && !usage.has(i)) unused++;
  if (!unused) return showToast("No unused slots to prune.");
  if (!confirm(`Delete ${unused} unused ${dev === "mmt8" ? "part" : "pattern"}${unused === 1 ? "" : "s"}? (Undoable with Ctrl+Z)`)) return;
  const n = store.pruneUnusedUnits(dev);
  showToast(`Pruned ${n} unused ${dev === "mmt8" ? "part" : "pattern"}${n === 1 ? "" : "s"}`);
});

// Song Organizer controls
$("btnNewSong").addEventListener("click", () => {
  const dev = store.activeDevice;
  const slot = store.createSong(dev, 0);
  if (slot < 0) return showToast("All 100 song slots are full.", true);
  ui.selection[dev] = { kind: "song", slot };
  renderAll();
  showToast(`Created Song ${formatSlot(slot)}`);
});
$("btnCompactSongs").addEventListener("click", () => openCompactModal("song"));
$("chkEmptySongs").addEventListener("change", renderSongsList);

// MIDI File Export Modal wiring
$("midiExportTempo").addEventListener("input", updateMidiExportSummary);
$("chkExpSysEx").addEventListener("change", updateMidiExportSummary);
$("chkExpVisibleTracks").addEventListener("change", () => {
  const part = store.banks.mmt8.units[midiExportState.slot];
  if (part) {
    const mask = $("chkExpVisibleTracks").checked ? (ui.inspectView.trackMask ?? 0xff) : 0xff;
    const { channels } = analyzeMmt8PartChannels(part, mask);
    // Keep only channels still present, or select all if none remain
    const present = new Set(channels.map((c) => c.channel));
    const kept = [...midiExportState.selectedChannels].filter((c) => present.has(c));
    midiExportState.selectedChannels = new Set(kept.length ? kept : present);
  }
  renderMidiExportChannels();
});
$("btnExpChanAll").addEventListener("click", () => {
  const part = store.banks.mmt8.units[midiExportState.slot];
  if (!part) return;
  const mask = $("chkExpVisibleTracks").checked ? (ui.inspectView.trackMask ?? 0xff) : 0xff;
  const { channels } = analyzeMmt8PartChannels(part, mask);
  midiExportState.selectedChannels = new Set(channels.map((c) => c.channel));
  renderMidiExportChannels();
});
$("btnExpChanNone").addEventListener("click", () => {
  midiExportState.selectedChannels.clear();
  renderMidiExportChannels();
});
$("midiExportHrChan").addEventListener("change", updateMidiExportSummary);
$("midiExportHrNoteMap").addEventListener("change", updateMidiExportSummary);
$("btnExpDrumAll").addEventListener("click", () => {
  const pat = store.banks.hr16.units[midiExportState.slot];
  if (!pat) return;
  midiExportState.selectedDrums = new Set(pat.usedDrums);
  renderMidiExportDrums();
});
$("btnExpDrumNone").addEventListener("click", () => {
  midiExportState.selectedDrums.clear();
  renderMidiExportDrums();
});
$("midiExportForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const res = buildCurrentMidiExport();
  if (!res) return;
  downloadBytes(res.bytes, res.filename, "audio/midi");
  $("midiExportModal").close();
  showToast(`Exported ${res.filename} (${res.bytes.length.toLocaleString()} bytes)`);
});

// MIDI Modal wiring
$("btnMidi").addEventListener("click", openMidiModal);
$("midiInSel").addEventListener("change", () => {
  storePref("mmhr.midiIn", $("midiInSel").value);
  updateMidiUi();
});
$("midiOutSel").addEventListener("change", () => {
  storePref("mmhr.midiOut", $("midiOutSel").value);
  syncMidiPlaybackPort();
  renderPlayOutChip();
  updateMidiUi();
});
$("chkMidiWire").addEventListener("change", () => {
  storePref("mmhr.wire", $("chkMidiWire").checked ? "1" : "0");
});
if (loadPref("mmhr.wire") !== null) {
  $("chkMidiWire").checked = loadPref("mmhr.wire") === "1";
}
$("btnRxStart").addEventListener("click", () => midi.startReceive($("midiInSel").value));
$("btnRxStop").addEventListener("click", () => midi.stopReceive());
$("btnClearLog").addEventListener("click", () => { $("midiLog").textContent = ""; });
$("btnHrRequest").addEventListener("click", async () => {
  try {
    if (!midi.getRxStatus().listening && $("midiInSel").value) {
      midi.startReceive($("midiInSel").value);
    }
    await midi.requestHr16Dump($("midiOutSel").value);
  } catch (e) {
    showToast(e.message, true);
  }
});
$("btnHrTest").addEventListener("click", async () => {
  try {
    if (!midi.getRxStatus().listening && $("midiInSel").value) {
      midi.startReceive($("midiInSel").value);
    }
    await midi.sendHr16MidiTest($("midiOutSel").value);
  } catch (e) {
    showToast(e.message, true);
  }
});
$("btnMidiSend").addEventListener("click", async () => {
  try {
    const syx = buildActiveSysex();
    updateMidiUi();
    await midi.sendSysex($("midiOutSel").value, syx, {
      wirePacing: $("chkMidiWire").checked,
    });
  } catch (e) {
    showToast(e.message, true);
  }
});
$("btnMidiAbort").addEventListener("click", () => midi.abortSend());

$("btnTapeSaveSyx").addEventListener("click", () => {
  if (!lastDecodedTape) return;
  downloadBytes(lastDecodedTape.sysex, lastDecodedTape.filename, "application/octet-stream");
  showToast(`Saved ${lastDecodedTape.filename} (${lastDecodedTape.sysex.length.toLocaleString()} bytes)`);
});

// Close modal buttons
document.querySelectorAll("[data-close-modal]").forEach((btn) => {
  btn.addEventListener("click", () => $(btn.dataset.closeModal).close());
});

// Window-wide .syx file drag & drop
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (e.dataTransfer?.types?.includes("Files")) {
    e.preventDefault();
    dragDepth++;
    $("dropOverlay").classList.remove("hidden");
  }
});
window.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (e.dataTransfer?.types?.includes("Files")) {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $("dropOverlay").classList.add("hidden");
  }
});
window.addEventListener("drop", (e) => {
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    dragDepth = 0;
    $("dropOverlay").classList.add("hidden");
    openSyxFiles(e.dataTransfer.files);
  }
});

// Global keyboard shortcuts
window.addEventListener("keydown", (e) => {
  const tag = e.target?.tagName;
  const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !inField) {
    e.preventDefault();
    if (e.shiftKey) store.redo();
    else store.undo();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y" && !inField) {
    e.preventDefault();
    store.redo();
  } else if (e.key === " " && !inField && audio.playing) {
    e.preventDefault();
    audio.stop();
  } else if (e.key === "ArrowLeft" && !inField && audio.isPlayingSong()) {
    e.preventDefault();
    audio.prevStep();
  } else if (e.key === "ArrowRight" && !inField && audio.isPlayingSong()) {
    e.preventDefault();
    audio.nextStep();
  }
});

// Initial render
renderAll();
