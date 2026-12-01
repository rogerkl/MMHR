/**
 * Song editors for MMT-8 and HR-16 songs:
 * - Edit song name/tempo (MMT-8) or local label (HR-16)
 * - Add, reorder (drag & drop or arrows), duplicate, edit, and delete steps
 * - MMT-8: pick part 00..99 and toggle active tracks 1..8 per step
 * - HR-16: pick pattern 00..99 OR insert Tempo change (46..200 BPM), max 255 steps
 * - Inline broken-reference warnings + Quick Remap tool ("Replace X -> Y")
 */

import { analyzeMmt8Song } from "./mmt8.js";
import { HR16_MAX_SONG_STEPS, analyzeHr16Song } from "./hr16.js";
import { formatDuration, formatSlot } from "./sysex.js";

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

function buildUnitOptions(device, units, selectedSlot) {
  const opts = [];
  // Occupied slots first (sorted 00..99), plus selectedSlot if currently empty
  const occupied = [];
  for (let i = 0; i < 100; i++) {
    if (units[i]) occupied.push(i);
  }
  if (selectedSlot >= 0 && selectedSlot < 100 && !units[selectedSlot]) {
    opts.push(
      el("option", {
        value: String(selectedSlot),
        textContent: `${formatSlot(selectedSlot)} — (EMPTY!)`,
      })
    );
  }
  for (const i of occupied) {
    const u = units[i];
    const label =
      device === "mmt8"
        ? `${formatSlot(i)} — ${u.name.trim() || "(unnamed)"} (${u.beats}b)`
        : `${formatSlot(i)}${u.label ? ` — ${u.label}` : ""} (${u.beats}b, ${u.hits.length}h)`;
    opts.push(el("option", { value: String(i), textContent: label }));
  }
  if (!occupied.length && (selectedSlot < 0 || selectedSlot >= 100)) {
    opts.push(el("option", { value: "0", textContent: "00 — (empty)" }));
  }
  return opts;
}

function buildRemapBar(device, units, song, songSlot, onReplace) {
  const usedInSong = new Set();
  for (const step of song.steps) {
    if (device === "mmt8") usedInSong.add(step.part);
    else if (step.type === "pattern") usedInSong.add(step.pattern);
  }

  const fromSel = el("select", { className: "remap-sel" });
  const sortedFrom = [...usedInSong].sort((a, b) => a - b);
  if (!sortedFrom.length) {
    fromSel.append(el("option", { value: "0", textContent: "00" }));
  } else {
    for (const s of sortedFrom) {
      const u = units[s];
      const tag = u
        ? device === "mmt8"
          ? `${formatSlot(s)} ${u.name.trim()}`
          : `${formatSlot(s)}${u.label ? ` ${u.label}` : ""}`
        : `${formatSlot(s)} (EMPTY)`;
      fromSel.append(el("option", { value: String(s), textContent: tag }));
    }
  }

  const toSel = el("select", { className: "remap-sel" });
  for (let i = 0; i < 100; i++) {
    if (units[i]) {
      const tag =
        device === "mmt8"
          ? `${formatSlot(i)} ${units[i].name.trim()}`
          : `${formatSlot(i)}${units[i].label ? ` ${units[i].label}` : ""} (${units[i].beats}b)`;
      toSel.append(el("option", { value: String(i), textContent: tag }));
    }
  }
  if (!toSel.options.length) {
    toSel.append(el("option", { value: "0", textContent: "00 (empty)" }));
  }

  const unitWord = device === "mmt8" ? "Part" : "Pattern";
  return el(
    "div",
    { className: "remap-bar" },
    el("span", { className: "remap-label", textContent: `Remap ${unitWord}:` }),
    fromSel,
    el("span", { className: "remap-arrow", textContent: "→" }),
    toSel,
    el("button", {
      className: "btn btn-sm",
      disabled: !sortedFrom.length,
      textContent: "In This Song",
      onClick: () => onReplace(Number(fromSel.value), Number(toSel.value), songSlot),
    }),
    el("button", {
      className: "btn btn-sm",
      disabled: !sortedFrom.length,
      textContent: "In All Songs",
      onClick: () => onReplace(Number(fromSel.value), Number(toSel.value), -1),
    })
  );
}

/**
 * Lightweight in-place playhead updater for an open song editor.
 * Highlights the active step row and updates the header status pill without re-rendering inputs.
 */
export function updateSongPlayhead(container, playingStep) {
  const pill = container.querySelector(".now-playing-pill");
  if (pill) {
    if (playingStep) {
      pill.textContent = `▶ Step ${formatSlot(playingStep.stepIdx + 1)} · P${formatSlot(playingStep.unitSlot)} ${playingStep.unitLabel}`;
      pill.classList.remove("hidden");
    } else {
      pill.classList.add("hidden");
    }
  }
  const rows = container.querySelectorAll(".step-row[data-step-idx]");
  let activeRow = null;
  for (const row of rows) {
    const isHit = Boolean(playingStep && Number(row.dataset.stepIdx) === playingStep.stepIdx);
    row.classList.toggle("step-playing", isHit);
    if (isHit) activeRow = row;
  }
  if (activeRow) {
    activeRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

/* ============================================================================
 * MMT-8 Song Editor
 * ============================================================================ */

export function renderMmt8SongEditor(container, {
  slot,
  song,
  parts,
  isPlaying,
  playingStep,
  onPlayToggle,
  onPrevStep,
  onNextStep,
  onPlayFromStep,
  onUpdateSong,
  onReplacePart,
  onMoveToSlot,
  onDuplicate,
  onDelete,
  onInspectPart,
}) {
  container.innerHTML = "";
  const analysis = analyzeMmt8Song(song, parts);

  const nameInput = el("input", {
    type: "text",
    className: "inline-name-input",
    maxlength: "14",
    value: song.name.trimEnd(),
    placeholder: "NO SONG NAME",
  });
  nameInput.addEventListener("change", () => {
    onUpdateSong(slot, (s) => {
      s.name = nameInput.value.padEnd(14, " ").slice(0, 14);
    });
  });

  const tempoInput = el("input", {
    type: "number",
    className: "mini-num",
    min: "20",
    max: "250",
    value: String(song.tempo),
  });
  tempoInput.addEventListener("change", () => {
    const val = Math.max(20, Math.min(250, Math.round(Number(tempoInput.value) || 120)));
    onUpdateSong(slot, (s) => {
      s.tempo = val;
    });
  });

  const nowPlayingPill = el("span", {
    className: `now-playing-pill ${playingStep ? "" : "hidden"}`,
    textContent: playingStep
      ? `▶ Step ${formatSlot(playingStep.stepIdx + 1)} · P${formatSlot(playingStep.unitSlot)} ${playingStep.unitLabel}`
      : "",
  });

  const header = el(
    "div",
    { className: "inspector-header" },
    el(
      "div",
      { className: "inspector-title-row" },
      el("span", { className: "slot-pill large song", textContent: `S${formatSlot(slot)}` }),
      nameInput,
      el(
        "div",
        { className: "inspector-actions" },
        isPlaying
          ? el("button", {
              className: "btn",
              title: "Previous step (←)",
              onClick: onPrevStep,
              textContent: "⏮",
            })
          : null,
        el("button", {
          className: `btn ${isPlaying ? "btn-danger" : "btn-accent"}`,
          disabled: !song.steps.length,
          onClick: () => onPlayToggle(slot),
          textContent: isPlaying ? "■ Stop" : "▶ Play",
        }),
        isPlaying
          ? el("button", {
              className: "btn",
              title: "Next step (→)",
              onClick: onNextStep,
              textContent: "⏭",
            })
          : null,
        el("label", { className: "tempo-chip" }, tempoInput, el("span", { textContent: "BPM" })),
        el("button", { className: "btn", onClick: () => onMoveToSlot(slot), textContent: "Move #" }),
        el("button", { className: "btn", onClick: () => onDuplicate(slot), textContent: "Dup" }),
        el("button", { className: "btn btn-ghost-danger", onClick: () => onDelete(slot), textContent: "Delete" })
      )
    ),
    el(
      "div",
      { className: "meta-strip" },
      nowPlayingPill,
      el("span", { className: "meta-item", textContent: `${song.steps.length} steps` }),
      el("span", { className: "meta-item", textContent: `${analysis.beats} beats (~${formatDuration(analysis.seconds)})` }),
      el("span", {
        className: "meta-item",
        textContent: `Ch: ${analysis.channels.length ? analysis.channels.join(", ") : "—"}`,
      })
    )
  );
  container.append(header);

  if (analysis.missingParts.length) {
    container.append(
      el("div", {
        className: "warn-banner",
        textContent: `Missing parts referenced by this song: ${analysis.missingParts.map((p) => `P${formatSlot(p)}`).join(", ")}. Remap them below or import the missing parts.`,
      })
    );
  }

  container.append(buildRemapBar("mmt8", parts, song, slot, onReplacePart));

  // Steps list
  const stepsWrap = el("div", { className: "steps-list" });
  let dragFrom = -1;

  song.steps.forEach((step, idx) => {
    const part = parts[step.part];
    const isStepPlaying = Boolean(playingStep && playingStep.stepIdx === idx);
    const row = el("div", {
      className: `step-row ${part ? "" : "step-broken"} ${isStepPlaying ? "step-playing" : ""}`,
      "data-step-idx": String(idx),
      draggable: "true",
    });

    row.addEventListener("dragstart", (e) => {
      dragFrom = idx;
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(idx));
    });
    row.addEventListener("dragend", () => {
      dragFrom = -1;
      row.classList.remove("dragging");
    });
    row.addEventListener("dragover", (e) => {
      if (dragFrom >= 0 && dragFrom !== idx) {
        e.preventDefault();
        row.classList.add("drag-over");
      }
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      if (dragFrom >= 0 && dragFrom !== idx) {
        const from = dragFrom;
        onUpdateSong(slot, (s) => {
          const [item] = s.steps.splice(from, 1);
          s.steps.splice(idx, 0, item);
        });
      }
    });

    const partSel = el("select", { className: "step-unit-sel" }, ...buildUnitOptions("mmt8", parts, step.part));
    partSel.value = String(step.part);
    partSel.addEventListener("change", () => {
      const nextPart = Number(partSel.value);
      onUpdateSong(slot, (s) => {
        s.steps[idx].part = nextPart;
      });
    });

    const maskEl = el("div", { className: "track-mask-pills", title: "Toggle active tracks 1–8 for this step" });
    for (let t = 1; t <= 8; t++) {
      const on = Boolean((step.mask >> (t - 1)) & 1);
      const hasData = part && (part.tracks[t] || []).length > 0;
      maskEl.append(
        el("button", {
          className: `mask-pill ${on ? "on" : "off"} ${hasData ? "has-data" : ""}`,
          textContent: String(t),
          title: `Track ${t}: ${on ? "ON" : "MUTED"}${hasData ? " (has events)" : " (empty)"}`,
          onClick: () => {
            onUpdateSong(slot, (s) => {
              s.steps[idx].mask ^= 1 << (t - 1);
            });
          },
        })
      );
    }

    row.append(
      el("span", { className: "drag-handle", textContent: "⋮⋮", title: "Drag to reorder step" }),
      el("button", {
        className: "icon-btn",
        disabled: !part,
        title: `Play song from step ${idx + 1}`,
        textContent: "▶",
        onClick: () => onPlayFromStep(slot, idx),
      }),
      el("span", { className: "step-idx mono", textContent: String(idx + 1).padStart(2, "0") }),
      partSel,
      el("button", {
        className: "icon-btn",
        disabled: !part,
        title: "Inspect part",
        textContent: "👁",
        onClick: () => onInspectPart(step.part),
      }),
      maskEl,
      el(
        "div",
        { className: "step-btns" },
        el("button", {
          className: "icon-btn",
          disabled: idx === 0,
          title: "Move step up",
          textContent: "↑",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              [s.steps[idx - 1], s.steps[idx]] = [s.steps[idx], s.steps[idx - 1]];
            }),
        }),
        el("button", {
          className: "icon-btn",
          disabled: idx === song.steps.length - 1,
          title: "Move step down",
          textContent: "↓",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              [s.steps[idx + 1], s.steps[idx]] = [s.steps[idx], s.steps[idx + 1]];
            }),
        }),
        el("button", {
          className: "icon-btn",
          title: "Duplicate step below",
          textContent: "⧉",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              s.steps.splice(idx + 1, 0, { part: step.part, mask: step.mask });
            }),
        }),
        el("button", {
          className: "icon-btn danger",
          title: "Remove step",
          textContent: "×",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              s.steps.splice(idx, 1);
            }),
        })
      )
    );
    stepsWrap.append(row);
  });

  if (!song.steps.length) {
    stepsWrap.append(
      el("div", { className: "empty-pane", textContent: "No steps yet. Add a part below to build this song." })
    );
  }
  container.append(stepsWrap);

  // Add step bar
  const firstOccupied = parts.findIndex((p) => p !== null);
  const defaultPart = song.steps.length
    ? song.steps[song.steps.length - 1].part
    : firstOccupied >= 0
      ? firstOccupied
      : 0;
  const addSel = el("select", { className: "step-unit-sel" }, ...buildUnitOptions("mmt8", parts, defaultPart));
  addSel.value = String(defaultPart);

  container.append(
    el(
      "div",
      { className: "add-step-bar" },
      addSel,
      el("button", {
        className: "btn btn-accent",
        textContent: "+ Add Step",
        onClick: () => {
          const p = Number(addSel.value) || 0;
          onUpdateSong(slot, (s) => {
            s.steps.push({ part: p, mask: 0xff });
          });
        },
      })
    )
  );
}

/* ============================================================================
 * HR-16 Song Editor
 * ============================================================================ */

export function renderHr16SongEditor(container, {
  slot,
  song,
  patterns,
  baseTempo,
  isPlaying,
  playingStep,
  onPlayToggle,
  onPrevStep,
  onNextStep,
  onPlayFromStep,
  onUpdateSong,
  onLabelChange,
  onReplacePattern,
  onMoveToSlot,
  onDuplicate,
  onDelete,
  onInspectPattern,
}) {
  container.innerHTML = "";
  const analysis = analyzeHr16Song(song, patterns, baseTempo);

  const labelInput = el("input", {
    type: "text",
    className: "inline-name-input",
    maxlength: "32",
    value: song.label || "",
    placeholder: "Local label (not saved in HR-16 SysEx)",
  });
  labelInput.addEventListener("change", () => onLabelChange(slot, labelInput.value));

  const nowPlayingPill = el("span", {
    className: `now-playing-pill ${playingStep ? "" : "hidden"}`,
    textContent: playingStep
      ? `▶ Step ${formatSlot(playingStep.stepIdx + 1)} · P${formatSlot(playingStep.unitSlot)} ${playingStep.unitLabel}`
      : "",
  });

  const header = el(
    "div",
    { className: "inspector-header" },
    el(
      "div",
      { className: "inspector-title-row" },
      el("span", { className: "slot-pill large hr-song", textContent: `S${formatSlot(slot)}` }),
      labelInput,
      el(
        "div",
        { className: "inspector-actions" },
        isPlaying
          ? el("button", {
              className: "btn",
              title: "Previous step (←)",
              onClick: onPrevStep,
              textContent: "⏮",
            })
          : null,
        el("button", {
          className: `btn ${isPlaying ? "btn-danger" : "btn-accent"}`,
          disabled: analysis.patternSteps === 0,
          onClick: () => onPlayToggle(slot),
          textContent: isPlaying ? "■ Stop" : "▶ Play",
        }),
        isPlaying
          ? el("button", {
              className: "btn",
              title: "Next step (→)",
              onClick: onNextStep,
              textContent: "⏭",
            })
          : null,
        el("button", { className: "btn", onClick: () => onMoveToSlot(slot), textContent: "Move #" }),
        el("button", { className: "btn", onClick: () => onDuplicate(slot), textContent: "Dup" }),
        el("button", { className: "btn btn-ghost-danger", onClick: () => onDelete(slot), textContent: "Delete" })
      )
    ),
    el(
      "div",
      { className: "meta-strip" },
      nowPlayingPill,
      el("span", { className: "meta-item", textContent: `${song.steps.length} / ${HR16_MAX_SONG_STEPS} steps (${analysis.patternSteps} patterns)` }),
      el("span", { className: "meta-item", textContent: `${analysis.beats} beats (~${formatDuration(analysis.seconds)})` }),
      el("span", {
        className: "meta-item",
        textContent: analysis.tempos.length
          ? `Tempos: ${analysis.tempos.join(" → ")} BPM`
          : `Base tempo: ${baseTempo} BPM`,
      })
    )
  );
  container.append(header);

  if (analysis.missingPatterns.length) {
    container.append(
      el("div", {
        className: "warn-banner",
        textContent: `Missing patterns referenced by this song: ${analysis.missingPatterns.map((p) => `P${formatSlot(p)}`).join(", ")}. Remap them below or import the missing patterns.`,
      })
    );
  }

  container.append(buildRemapBar("hr16", patterns, song, slot, onReplacePattern));

  // Steps list
  const stepsWrap = el("div", { className: "steps-list" });
  let dragFrom = -1;

  song.steps.forEach((step, idx) => {
    const isTempo = step.type === "tempo";
    const pat = !isTempo ? patterns[step.pattern] : null;
    const isStepPlaying = Boolean(playingStep && playingStep.stepIdx === idx);
    const row = el("div", {
      className: `step-row ${isTempo ? "step-tempo" : pat ? "" : "step-broken"} ${isStepPlaying ? "step-playing" : ""}`,
      "data-step-idx": String(idx),
      draggable: "true",
    });

    row.addEventListener("dragstart", (e) => {
      dragFrom = idx;
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(idx));
    });
    row.addEventListener("dragend", () => {
      dragFrom = -1;
      row.classList.remove("dragging");
    });
    row.addEventListener("dragover", (e) => {
      if (dragFrom >= 0 && dragFrom !== idx) {
        e.preventDefault();
        row.classList.add("drag-over");
      }
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      if (dragFrom >= 0 && dragFrom !== idx) {
        const from = dragFrom;
        onUpdateSong(slot, (s) => {
          const [item] = s.steps.splice(from, 1);
          s.steps.splice(idx, 0, item);
        });
      }
    });

    row.append(
      el("span", { className: "drag-handle", textContent: "⋮⋮", title: "Drag to reorder step" }),
      el("button", {
        className: "icon-btn",
        disabled: isTempo || !pat,
        title: isTempo ? "Tempo step" : `Play song from step ${idx + 1}`,
        textContent: isTempo ? "·" : "▶",
        onClick: () => onPlayFromStep(slot, idx),
      }),
      el("span", { className: "step-idx mono", textContent: String(idx + 1).padStart(2, "0") })
    );

    if (isTempo) {
      const bpmInput = el("input", {
        type: "number",
        className: "mini-num",
        min: "46",
        max: "200",
        value: String(step.bpm),
      });
      bpmInput.addEventListener("change", () => {
        const val = Math.max(46, Math.min(200, Math.round(Number(bpmInput.value) || 120)));
        onUpdateSong(slot, (s) => {
          s.steps[idx].bpm = val;
        });
      });
      row.append(
        el("span", { className: "tempo-badge", textContent: "TEMPO" }),
        bpmInput,
        el("span", { className: "muted", textContent: "BPM (46–200)" })
      );
    } else {
      const patSel = el(
        "select",
        { className: "step-unit-sel" },
        ...buildUnitOptions("hr16", patterns, step.pattern)
      );
      patSel.value = String(step.pattern);
      patSel.addEventListener("change", () => {
        const nextPat = Number(patSel.value);
        onUpdateSong(slot, (s) => {
          s.steps[idx].pattern = nextPat;
        });
      });
      row.append(
        patSel,
        el("button", {
          className: "icon-btn",
          disabled: !pat,
          title: "Inspect pattern",
          textContent: "👁",
          onClick: () => onInspectPattern(step.pattern),
        })
      );
    }

    row.append(
      el("span", { className: "flex-spacer" }),
      el(
        "div",
        { className: "step-btns" },
        el("button", {
          className: "icon-btn",
          disabled: idx === 0,
          title: "Move step up",
          textContent: "↑",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              [s.steps[idx - 1], s.steps[idx]] = [s.steps[idx], s.steps[idx - 1]];
            }),
        }),
        el("button", {
          className: "icon-btn",
          disabled: idx === song.steps.length - 1,
          title: "Move step down",
          textContent: "↓",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              [s.steps[idx + 1], s.steps[idx]] = [s.steps[idx], s.steps[idx + 1]];
            }),
        }),
        el("button", {
          className: "icon-btn",
          disabled: song.steps.length >= HR16_MAX_SONG_STEPS,
          title: "Duplicate step below",
          textContent: "⧉",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              s.steps.splice(idx + 1, 0, { ...step });
            }),
        }),
        el("button", {
          className: "icon-btn danger",
          title: "Remove step",
          textContent: "×",
          onClick: () =>
            onUpdateSong(slot, (s) => {
              s.steps.splice(idx, 1);
            }),
        })
      )
    );
    stepsWrap.append(row);
  });

  if (!song.steps.length) {
    stepsWrap.append(
      el("div", { className: "empty-pane", textContent: "No steps yet. Add a pattern or tempo change below." })
    );
  }
  container.append(stepsWrap);

  // Add step bar
  const firstOccupied = patterns.findIndex((p) => p !== null);
  const lastPatStep = [...song.steps].reverse().find((s) => s.type === "pattern");
  const defaultPat = lastPatStep ? lastPatStep.pattern : firstOccupied >= 0 ? firstOccupied : 0;
  const addSel = el(
    "select",
    { className: "step-unit-sel" },
    ...buildUnitOptions("hr16", patterns, defaultPat)
  );
  addSel.value = String(defaultPat);

  const atMax = song.steps.length >= HR16_MAX_SONG_STEPS;
  container.append(
    el(
      "div",
      { className: "add-step-bar" },
      addSel,
      el("button", {
        className: "btn btn-accent",
        disabled: atMax,
        textContent: "+ Add Pattern",
        onClick: () => {
          const p = Number(addSel.value) || 0;
          onUpdateSong(slot, (s) => {
            if (s.steps.length < HR16_MAX_SONG_STEPS) s.steps.push({ type: "pattern", pattern: p });
          });
        },
      }),
      el("button", {
        className: "btn",
        disabled: atMax,
        textContent: "+ Tempo Step",
        onClick: () => {
          onUpdateSong(slot, (s) => {
            if (s.steps.length < HR16_MAX_SONG_STEPS) {
              s.steps.push({ type: "tempo", bpm: Math.max(46, Math.min(200, baseTempo || 120)) });
            }
          });
        },
      })
    )
  );
}
