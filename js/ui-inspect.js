/**
 * Inspector components for MMT-8 Parts (piano roll, track controls, event table)
 * and HR-16 Patterns (hit grid, kit voice/level/pan/tune table).
 */

import {
  MMT8_PPQN,
  getMmt8PartStats,
  midiNoteName,
} from "./mmt8.js";
import {
  HR16_DRUMS,
  HR16_PPQN,
  hr16VoiceName,
} from "./hr16.js";
import { formatSlot } from "./sysex.js";

const TRACK_COLORS = [
  "#58a6ff", // T1
  "#f0883e", // T2
  "#3fb950", // T3
  "#d2a8ff", // T4
  "#f778ba", // T5
  "#79c0ff", // T6
  "#e3b341", // T7
  "#56d364", // T8
];

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const ch of children) {
    if (ch !== null && ch !== undefined && ch !== false) {
      node.append(typeof ch === "string" ? document.createTextNode(ch) : ch);
    }
  }
  return node;
}

/* ============================================================================
 * MMT-8 Part Inspector
 * ============================================================================ */

export function renderMmt8PartInspector(container, {
  slot,
  part,
  usage,
  previewTempo,
  isPlaying,
  viewState,
  onTempoChange,
  onPlayToggle,
  onTrackMaskChange,
  onExportMidi,
  onRename,
  onChannelChange,
  onMoveToSlot,
  onDuplicate,
  onDelete,
  onJumpToSong,
}) {
  container.innerHTML = "";
  const stats = getMmt8PartStats(part);
  const trackMask = viewState.trackMask ?? 0xff;
  const subTab = viewState.partTab || "pianoroll";

  // Header
  const nameInput = el("input", {
    type: "text",
    className: "inline-name-input",
    maxlength: "14",
    value: part.name.trimEnd(),
    placeholder: "NO PART NAME",
    title: "Part name (up to 14 ASCII characters)",
  });
  nameInput.addEventListener("change", () => onRename(slot, nameInput.value));

  const tempoInput = el("input", {
    type: "number",
    className: "mini-num",
    min: "30",
    max: "250",
    value: String(previewTempo),
    title: "Preview tempo (BPM)",
  });
  tempoInput.addEventListener("change", () => {
    const val = Math.max(30, Math.min(250, Number(tempoInput.value) || 120));
    onTempoChange(val);
  });

  const header = el(
    "div",
    { className: "inspector-header" },
    el(
      "div",
      { className: "inspector-title-row" },
      el("span", { className: "slot-pill large", textContent: `P${formatSlot(slot)}` }),
      nameInput,
      el(
        "div",
        { className: "inspector-actions" },
        el(
          "button",
          {
            className: `btn ${isPlaying ? "btn-danger" : "btn-accent"}`,
            onClick: () => onPlayToggle(slot, trackMask),
            textContent: isPlaying ? "■ Stop" : "▶ Play",
          }
        ),
        el("label", { className: "tempo-chip" }, tempoInput, el("span", { textContent: "BPM" })),
        el("button", { className: "btn", title: "Export part as a Standard MIDI File (.mid)", onClick: () => onExportMidi(slot), textContent: "Export .mid" }),
        el("button", { className: "btn", onClick: () => onMoveToSlot(slot), textContent: "Move #" }),
        el("button", { className: "btn", onClick: () => onDuplicate(slot), textContent: "Dup" }),
        el("button", { className: "btn btn-ghost-danger", onClick: () => onDelete(slot), textContent: "Delete" })
      )
    ),
    el(
      "div",
      { className: "meta-strip" },
      el("span", { className: "meta-item", textContent: `${part.beats} beats (${part.beats * MMT8_PPQN} ticks)` }),
      el("span", { className: "meta-item", textContent: `${part.size} bytes` }),
      el("span", { className: "meta-item", textContent: `${stats.counts.note} notes · ${stats.totalEvents} events` }),
      el("span", {
        className: "meta-item",
        textContent: `Ch: ${stats.activeChannels.length ? stats.activeChannels.join(", ") : "—"}`,
      }),
      usage && usage.songs.length
        ? el(
            "span",
            { className: "meta-item usage-links" },
            "Used in: ",
            ...usage.songs.map((s) =>
              el("button", {
                className: "link-chip",
                textContent: `S${formatSlot(s)}`,
                onClick: () => onJumpToSong(s),
              })
            )
          )
        : el("span", { className: "meta-item muted", textContent: "Unused in songs" })
    )
  );
  container.append(header);

  if (part.problems.length) {
    container.append(
      el("div", { className: "warn-banner", textContent: `Warnings: ${part.problems.join(" • ")}` })
    );
  }

  // Tracks 1..8 strip (toggle view/audition + edit channel override)
  const trackStrip = el("div", { className: "track-grid" });
  for (let t = 1; t <= 8; t++) {
    const evs = part.tracks[t] || [];
    const noteCount = evs.filter((e) => e.kind === "note").length;
    const otherCount = evs.length - noteCount;
    const active = Boolean((trackMask >> (t - 1)) & 1);
    const color = TRACK_COLORS[t - 1];

    const chanSel = el("select", {
      className: "track-chan-sel",
      title: `Track ${t} MIDI channel override (0 = events' own)`,
    });
    chanSel.append(el("option", { value: "0", textContent: "Own" }));
    for (let c = 1; c <= 16; c++) {
      chanSel.append(el("option", { value: String(c), textContent: `Ch ${c}` }));
    }
    chanSel.value = String(part.channels[t] || 0);
    chanSel.addEventListener("change", () => onChannelChange(slot, t, Number(chanSel.value)));

    const toggleBtn = el(
      "button",
      {
        className: `track-toggle ${active ? "on" : "off"} ${evs.length ? "" : "empty"}`,
        style: active ? `border-color:${color};` : "",
        title: `Mute/unmute Track ${t} (works live during playback)`,
        onClick: () => {
          viewState.trackMask = trackMask ^ (1 << (t - 1));
          if (onTrackMaskChange) onTrackMaskChange(slot, viewState.trackMask);
          renderMmt8PartInspector(container, {
            slot, part, usage, previewTempo, isPlaying, viewState,
            onTempoChange, onPlayToggle, onTrackMaskChange, onExportMidi, onRename, onChannelChange,
            onMoveToSlot, onDuplicate, onDelete, onJumpToSong,
          });
        },
      },
      el("span", { className: "track-dot", style: `background:${color}` }),
      el("span", { className: "track-num", textContent: `T${t}` }),
      el("span", {
        className: "track-cnt",
        textContent: evs.length ? `${noteCount}n${otherCount ? `+${otherCount}` : ""}` : "—",
      })
    );

    trackStrip.append(el("div", { className: "track-cell" }, toggleBtn, chanSel));
  }
  container.append(trackStrip);

  // Sub-tabs: Piano Roll | Event List
  const tabBar = el(
    "div",
    { className: "subtab-bar" },
    el("button", {
      className: `subtab ${subTab === "pianoroll" ? "active" : ""}`,
      textContent: "Piano Roll",
      onClick: () => {
        viewState.partTab = "pianoroll";
        renderMmt8PartInspector(container, {
          slot, part, usage, previewTempo, isPlaying, viewState,
          onTempoChange, onPlayToggle, onTrackMaskChange, onExportMidi, onRename, onChannelChange,
          onMoveToSlot, onDuplicate, onDelete, onJumpToSong,
        });
      },
    }),
    el("button", {
      className: `subtab ${subTab === "events" ? "active" : ""}`,
      textContent: `Event List (${stats.totalEvents})`,
      onClick: () => {
        viewState.partTab = "events";
        renderMmt8PartInspector(container, {
          slot, part, usage, previewTempo, isPlaying, viewState,
          onTempoChange, onPlayToggle, onTrackMaskChange, onExportMidi, onRename, onChannelChange,
          onMoveToSlot, onDuplicate, onDelete, onJumpToSong,
        });
      },
    }),
    el("span", { className: "subtab-spacer" }),
    el("button", {
      className: "btn btn-sm",
      textContent: "All Tracks",
      onClick: () => {
        viewState.trackMask = 0xff;
        if (onTrackMaskChange) onTrackMaskChange(slot, viewState.trackMask);
        renderMmt8PartInspector(container, {
          slot, part, usage, previewTempo, isPlaying, viewState,
          onTempoChange, onPlayToggle, onTrackMaskChange, onExportMidi, onRename, onChannelChange,
          onMoveToSlot, onDuplicate, onDelete, onJumpToSong,
        });
      },
    })
  );
  container.append(tabBar);

  if (subTab === "pianoroll") {
    container.append(buildPianoRoll(part, trackMask));
  } else {
    container.append(buildEventList(part, trackMask));
  }
}

function buildPianoRoll(part, trackMask) {
  const notes = [];
  for (let t = 1; t <= 8; t++) {
    if (!((trackMask >> (t - 1)) & 1)) continue;
    const force = part.channels[t];
    for (const ev of part.tracks[t] || []) {
      if (ev.kind === "note") {
        notes.push({
          ...ev,
          track: t,
          effectiveChannel: force >= 1 && force <= 16 ? force : ev.channel + 1,
        });
      }
    }
  }

  const wrap = el("div", { className: "pianoroll-wrap" });
  if (!notes.length) {
    wrap.append(
      el("div", {
        className: "empty-pane",
        textContent: "No MIDI notes in the selected track(s). Switch to Event List to view CC/PC/SysEx events.",
      })
    );
    return wrap;
  }

  let minNote = 127;
  let maxNote = 0;
  for (const n of notes) {
    if (n.note < minNote) minNote = n.note;
    if (n.note > maxNote) maxNote = n.note;
  }
  minNote = Math.max(0, minNote - 2);
  maxNote = Math.min(127, maxNote + 2);
  if (maxNote - minNote < 12) {
    const pad = Math.ceil((12 - (maxNote - minNote)) / 2);
    minNote = Math.max(0, minNote - pad);
    maxNote = Math.min(127, maxNote + pad);
  }

  const rows = maxNote - minNote + 1;
  const rowH = rows > 36 ? 10 : rows > 24 ? 13 : 16;
  const totalTicks = Math.max(MMT8_PPQN, part.beats * MMT8_PPQN);
  const pxPerBeat = Math.max(44, Math.min(96, Math.round(720 / Math.max(1, part.beats))));
  const leftAxis = 48;
  const topAxis = 22;
  const gridW = Math.max(320, Math.round(part.beats * pxPerBeat));
  const width = leftAxis + gridW + 12;
  const height = topAxis + rows * rowH + 8;

  const canvas = el("canvas", { className: "pianoroll-canvas" });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;

  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  // Background
  ctx.fillStyle = "#12151a";
  ctx.fillRect(0, 0, width, height);

  // Horizontal note lanes
  for (let n = minNote; n <= maxNote; n++) {
    const y = topAxis + (maxNote - n) * rowH;
    const pc = n % 12;
    const isBlack = pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10;
    ctx.fillStyle = isBlack ? "#151921" : "#1a1f29";
    ctx.fillRect(leftAxis, y, gridW, rowH);

    // Subtle divider
    ctx.fillStyle = pc === 0 ? "rgba(255,255,255,0.16)" : "rgba(255,255,255,0.04)";
    ctx.fillRect(leftAxis, y + rowH - 1, gridW, 1);

    // Key label on C notes or every few notes
    if (pc === 0 || rows <= 20 || n === maxNote || n === minNote) {
      ctx.fillStyle = pc === 0 ? "#c9d4e4" : "#6c7689";
      ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(midiNoteName(n), leftAxis - 6, y + rowH / 2);
    }
  }

  // Beat / Bar grid lines
  for (let b = 0; b <= part.beats; b++) {
    const x = leftAxis + Math.round((b * MMT8_PPQN * gridW) / totalTicks);
    const isBar = b % 4 === 0;
    ctx.fillStyle = isBar ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.08)";
    ctx.fillRect(x, topAxis, 1, rows * rowH);
    if (b < part.beats) {
      ctx.fillStyle = isBar ? "#d0d8e6" : "#6c7689";
      ctx.font = "10px ui-monospace, Menlo, Consolas, monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(String(b + 1), x + 3, topAxis - 4);
    }
  }

  // Draw notes & save hit boxes for hover tooltip
  const rects = [];
  for (const n of notes) {
    const x = leftAxis + (n.tick / totalTicks) * gridW;
    const w = Math.max(4, (Math.max(n.duration, 12) / totalTicks) * gridW);
    const y = topAxis + (maxNote - n.note) * rowH + 1;
    const h = Math.max(3, rowH - 2);
    const color = TRACK_COLORS[n.track - 1];
    const alpha = 0.42 + (Math.min(127, n.velocity || 80) / 127) * 0.58;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, Math.min(w, leftAxis + gridW - x), h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "rgba(0,0,0,0.45)";
    ctx.lineWidth = 0.75;
    ctx.strokeRect(x, y, Math.min(w, leftAxis + gridW - x), h);
    rects.push({ x, y, w: Math.min(w, leftAxis + gridW - x), h, note: n });
  }

  const tooltip = el("div", { className: "canvas-tooltip", textContent: "Hover a note for details" });
  canvas.addEventListener("mousemove", (e) => {
    const br = canvas.getBoundingClientRect();
    const mx = e.clientX - br.left;
    const my = e.clientY - br.top;
    let hit = null;
    for (let i = rects.length - 1; i >= 0; i--) {
      const r = rects[i];
      if (mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h) {
        hit = r.note;
        break;
      }
    }
    if (hit) {
      const beat = Math.floor(hit.tick / MMT8_PPQN) + 1;
      const rem = hit.tick % MMT8_PPQN;
      tooltip.textContent = `T${hit.track} (Ch ${hit.effectiveChannel}) · ${midiNoteName(hit.note)} (#${hit.note}) · Vel ${hit.velocity} · Beat ${beat}.${String(rem).padStart(2, "0")} · Dur ${hit.duration}t`;
    } else {
      tooltip.textContent = "Hover a note for details";
    }
  });

  wrap.append(el("div", { className: "pianoroll-scroll" }, canvas), tooltip);
  return wrap;
}

function buildEventList(part, trackMask) {
  const all = [];
  for (let t = 1; t <= 8; t++) {
    if (!((trackMask >> (t - 1)) & 1)) continue;
    const force = part.channels[t];
    for (const ev of part.tracks[t] || []) {
      all.push({
        ...ev,
        track: t,
        effectiveChannel: ev.kind === "syx" ? "—" : force >= 1 && force <= 16 ? force : ev.channel + 1,
      });
    }
  }
  all.sort((a, b) => a.tick - b.tick || a.track - b.track);

  const wrap = el("div", { className: "event-list-wrap" });
  if (!all.length) {
    wrap.append(el("div", { className: "empty-pane", textContent: "No events in the selected track(s)." }));
    return wrap;
  }

  const limit = 500;
  const table = el(
    "table",
    { className: "data-table" },
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { textContent: "Beat.Tick" }),
        el("th", { textContent: "Trk" }),
        el("th", { textContent: "Ch" }),
        el("th", { textContent: "Type" }),
        el("th", { textContent: "Details" })
      )
    )
  );
  const tbody = el("tbody");
  for (const ev of all.slice(0, limit)) {
    const beat = Math.floor(ev.tick / MMT8_PPQN) + 1;
    const rem = ev.tick % MMT8_PPQN;
    let detail = "";
    if (ev.kind === "note") {
      detail = `${midiNoteName(ev.note)} (${ev.note}) · vel ${ev.velocity} · dur ${ev.duration}t`;
    } else if (ev.kind === "cc") {
      detail = `CC #${ev.controller} = ${ev.value}`;
    } else if (ev.kind === "pc") {
      detail = `Program ${ev.program}`;
    } else if (ev.kind === "at") {
      detail = `Pressure ${ev.value}`;
    } else if (ev.kind === "bend") {
      const val = ((ev.msb << 7) | ev.lsb) - 8192;
      detail = `Bend ${val >= 0 ? "+" : ""}${val} (LSB ${ev.lsb}, MSB ${ev.msb})`;
    } else if (ev.kind === "syx") {
      detail = `${ev.bytes.length} bytes: ${ev.bytes
        .slice(0, 12)
        .map((b) => b.toString(16).toUpperCase().padStart(2, "0"))
        .join(" ")}${ev.bytes.length > 12 ? " …" : ""}`;
    }
    tbody.append(
      el(
        "tr",
        {},
        el("td", { className: "mono", textContent: `${beat}.${String(rem).padStart(2, "0")}` }),
        el("td", {
          className: "mono",
          style: `color:${TRACK_COLORS[ev.track - 1]}`,
          textContent: `T${ev.track}`,
        }),
        el("td", { className: "mono", textContent: String(ev.effectiveChannel) }),
        el("td", { textContent: ev.kind.toUpperCase() }),
        el("td", { className: "mono", textContent: detail })
      )
    );
  }
  table.append(tbody);
  wrap.append(table);
  if (all.length > limit) {
    wrap.append(
      el("div", {
        className: "hint-line",
        textContent: `Showing first ${limit} of ${all.length} events.`,
      })
    );
  }
  return wrap;
}

/* ============================================================================
 * HR-16 Pattern Inspector
 * ============================================================================ */

export function renderHr16PatternInspector(container, {
  slot,
  pattern,
  isB,
  usage,
  previewTempo,
  isPlaying,
  viewState,
  onTempoChange,
  onPlayToggle,
  onExportMidi,
  onLabelChange,
  onMoveToSlot,
  onDuplicate,
  onDelete,
  onJumpToSong,
}) {
  container.innerHTML = "";
  const subTab = viewState.patTab || "grid";
  const showAllDrums = Boolean(viewState.showAllDrums);

  const labelInput = el("input", {
    type: "text",
    className: "inline-name-input",
    maxlength: "32",
    value: pattern.label || "",
    placeholder: "Local label (not saved in HR-16 SysEx)",
    title: "Optional local label to help organize patterns (HR-16 SysEx does not store pattern names)",
  });
  labelInput.addEventListener("change", () => onLabelChange(slot, labelInput.value));

  const tempoInput = el("input", {
    type: "number",
    className: "mini-num",
    min: "30",
    max: "250",
    value: String(previewTempo),
    title: "Preview tempo (BPM)",
  });
  tempoInput.addEventListener("change", () => {
    const val = Math.max(30, Math.min(250, Number(tempoInput.value) || 120));
    onTempoChange(val);
  });

  const header = el(
    "div",
    { className: "inspector-header" },
    el(
      "div",
      { className: "inspector-title-row" },
      el("span", { className: "slot-pill large hr", textContent: `P${formatSlot(slot)}` }),
      labelInput,
      el(
        "div",
        { className: "inspector-actions" },
        el("button", {
          className: `btn ${isPlaying ? "btn-danger" : "btn-accent"}`,
          onClick: () => onPlayToggle(slot),
          textContent: isPlaying ? "■ Stop" : "▶ Play",
        }),
        el("label", { className: "tempo-chip" }, tempoInput, el("span", { textContent: "BPM" })),
        el("button", { className: "btn", title: "Export part as a Standard MIDI File (.mid)", onClick: () => onExportMidi(slot), textContent: "Export .mid" }),
        el("button", { className: "btn", onClick: () => onMoveToSlot(slot), textContent: "Move #" }),
        el("button", { className: "btn", onClick: () => onDuplicate(slot), textContent: "Dup" }),
        el("button", { className: "btn btn-ghost-danger", onClick: () => onDelete(slot), textContent: "Delete" })
      )
    ),
    el(
      "div",
      { className: "meta-strip" },
      el("span", { className: "meta-item", textContent: `${pattern.beats} beats (${pattern.clocks} clocks)` }),
      el("span", { className: "meta-item", textContent: `${pattern.hits.length} hits · ${pattern.usedDrums.length} drums` }),
      el("span", { className: "meta-item", textContent: `${pattern.size} bytes` }),
      usage && usage.songs.length
        ? el(
            "span",
            { className: "meta-item usage-links" },
            "Used in: ",
            ...usage.songs.map((s) =>
              el("button", {
                className: "link-chip",
                textContent: `S${formatSlot(s)}`,
                onClick: () => onJumpToSong(s),
              })
            )
          )
        : el("span", { className: "meta-item muted", textContent: "Unused in songs" })
    )
  );
  container.append(header);

  if (pattern.problems.length) {
    container.append(
      el("div", { className: "warn-banner", textContent: `Warnings: ${pattern.problems.join(" • ")}` })
    );
  }

  const rerender = () =>
    renderHr16PatternInspector(container, {
      slot, pattern, isB, usage, previewTempo, isPlaying, viewState,
      onTempoChange, onPlayToggle, onExportMidi, onLabelChange, onMoveToSlot,
      onDuplicate, onDelete, onJumpToSong,
    });

  const tabBar = el(
    "div",
    { className: "subtab-bar" },
    el("button", {
      className: `subtab ${subTab === "grid" ? "active" : ""}`,
      textContent: "Drum Grid",
      onClick: () => {
        viewState.patTab = "grid";
        rerender();
      },
    }),
    el("button", {
      className: `subtab ${subTab === "kit" ? "active" : ""}`,
      textContent: `Kit / Voices (${isB ? "HR-16:B" : "HR-16"})`,
      onClick: () => {
        viewState.patTab = "kit";
        rerender();
      },
    }),
    el("span", { className: "subtab-spacer" }),
    subTab === "grid"
      ? el(
          "label",
          { className: "inline-check" },
          el("input", {
            type: "checkbox",
            checked: showAllDrums,
            onChange: (e) => {
              viewState.showAllDrums = e.target.checked;
              rerender();
            },
          }),
          "Show unused drums"
        )
      : null
  );
  container.append(tabBar);

  if (subTab === "grid") {
    container.append(buildHr16Grid(pattern, isB, showAllDrums));
  } else {
    container.append(buildHr16KitTable(pattern, isB));
  }
}

function buildHr16Grid(pattern, isB, showAllDrums) {
  const wrap = el("div", { className: "drum-grid-wrap" });
  const drums = showAllDrums
    ? Array.from({ length: 16 }, (_, i) => i)
    : pattern.usedDrums;

  if (!drums.length) {
    wrap.append(el("div", { className: "empty-pane", textContent: "This pattern has no drum hits (empty beats)." }));
    return wrap;
  }

  // Pick cleanest step grid resolution that represents the hits nicely
  const totalTicks = Math.max(HR16_PPQN, pattern.beats * HR16_PPQN);
  let stepTicks = 24; // 1/16 default
  for (const cand of [24, 16, 12, 8, 6]) {
    if (pattern.hits.every((h) => h.tick % cand === 0)) {
      stepTicks = cand;
      break;
    }
  }
  const cols = Math.min(128, Math.max(4, Math.round(totalTicks / stepTicks)));
  const useExactCanvas = totalTicks / stepTicks > 128;

  // Group hits per drum into grid columns
  const gridMap = new Map();
  for (const d of drums) gridMap.set(d, new Map());
  for (const h of pattern.hits) {
    const col = Math.min(cols - 1, Math.floor((h.tick / totalTicks) * cols));
    const row = gridMap.get(h.drum);
    if (!row) continue;
    const prev = row.get(col);
    if (!prev || h.dynamics > prev.dynamics) {
      row.set(col, h);
    }
  }

  const beatsPerCol = pattern.beats / cols;
  const colsPerBeat = cols / Math.max(1, pattern.beats);
  const table = el("div", { className: "drum-matrix" });

  // Beat header row
  const headRow = el("div", { className: "dm-row dm-head" });
  headRow.append(el("div", { className: "dm-label", textContent: `Drum · ${useExactCanvas ? "overview" : `${HR16_PPQN / stepTicks}/beat`}` }));
  const headCells = el("div", { className: "dm-cells", style: `grid-template-columns: repeat(${cols}, minmax(14px, 1fr))` });
  for (let c = 0; c < cols; c++) {
    const isBeatStart = colsPerBeat >= 1 && c % Math.round(colsPerBeat) === 0;
    const beatNum = Math.floor(c * beatsPerCol) + 1;
    headCells.append(
      el("div", {
        className: `dm-head-cell ${isBeatStart ? "beat-start" : ""}`,
        textContent: isBeatStart ? String(beatNum) : "",
      })
    );
  }
  headRow.append(headCells);
  table.append(headRow);

  const infoBar = el("div", { className: "canvas-tooltip", textContent: "Hover a hit for beat, tick, and dynamics (0–7)" });

  for (const d of drums) {
    const kit = pattern.kit[d];
    const voice = hr16VoiceName(kit.voice, isB);
    const rowEl = el("div", { className: "dm-row" });
    rowEl.append(
      el(
        "div",
        { className: "dm-label", title: `${HR16_DRUMS[d]}: ${voice} (Lvl ${kit.level}, Pan ${kit.panLabel}, Tune ${kit.tune >= 0 ? "+" : ""}${kit.tune})` },
        el("span", { className: "dm-pad", textContent: HR16_DRUMS[d] }),
        el("span", { className: "dm-voice", textContent: voice })
      )
    );
    const cellsEl = el("div", {
      className: "dm-cells",
      style: `grid-template-columns: repeat(${cols}, minmax(14px, 1fr))`,
    });
    const rowHits = gridMap.get(d);
    for (let c = 0; c < cols; c++) {
      const hit = rowHits.get(c);
      const isBeatStart = colsPerBeat >= 1 && c % Math.round(colsPerBeat) === 0;
      const cell = el("div", {
        className: `dm-cell ${isBeatStart ? "beat-start" : ""} ${hit ? "hit" : ""}`,
      });
      if (hit) {
        const opacity = 0.35 + (hit.dynamics / 7) * 0.65;
        cell.style.setProperty("--dyn", String(opacity));
        cell.textContent = String(hit.dynamics);
        const beat = Math.floor(hit.tick / HR16_PPQN) + 1;
        const rem = hit.tick % HR16_PPQN;
        cell.addEventListener("mouseenter", () => {
          infoBar.textContent = `${HR16_DRUMS[d]} (${voice}) · Beat ${beat}.${String(rem).padStart(2, "0")} · Dynamics ${hit.dynamics}/7`;
        });
      }
      cellsEl.append(cell);
    }
    rowEl.append(cellsEl);
    table.append(rowEl);
  }

  wrap.append(el("div", { className: "dm-scroll" }, table), infoBar);
  return wrap;
}

function buildHr16KitTable(pattern, isB) {
  const used = new Set(pattern.usedDrums);
  const table = el(
    "table",
    { className: "data-table" },
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { textContent: "Pad" }),
        el("th", { textContent: "Voice" }),
        el("th", { textContent: "Level" }),
        el("th", { textContent: "Out" }),
        el("th", { textContent: "Pan" }),
        el("th", { textContent: "Tune" })
      )
    )
  );
  const tbody = el("tbody");
  for (const k of pattern.kit) {
    const isUsed = used.has(k.drum);
    tbody.append(
      el(
        "tr",
        { className: isUsed ? "kit-used" : "kit-unused" },
        el("td", { className: "mono", textContent: `${isUsed ? "● " : "  "}${HR16_DRUMS[k.drum]}` }),
        el("td", {
          textContent: `${String(k.voice + 1).padStart(2, "0")} ${hr16VoiceName(k.voice, isB)}`,
        }),
        el("td", { className: "mono", textContent: String(k.level) }),
        el("td", { className: "mono", textContent: k.out ? "Aux" : "Mix" }),
        el("td", { className: "mono", textContent: k.panLabel }),
        el("td", { className: "mono", textContent: k.tune >= 0 ? `+${k.tune}` : String(k.tune) })
      )
    );
  }
  table.append(tbody);
  return el("div", { className: "event-list-wrap" }, table);
}
