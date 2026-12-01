# MMHR — Alesis MMT-8 & HR-16 Bank Organizer

A zero-dependency web application for receiving, inspecting, reorganizing, combining, and sending SysEx memory dumps for the **Alesis MMT-8** sequencer and **Alesis HR-16 / HR-16:B** drum machine.

**Live App (GitHub Pages):** <https://rogerkl.github.io/MMHR/>

## Features

- **Open & Save `.syx` and Cassette `.wav` files** — drag and drop one or multiple `.syx` dumps or Alesis cassette backup `.wav` recordings anywhere in the window. MMT-8 (`F0 00 00 0E 00` / tape `55 80 01`) and HR-16 / HR-16:B (`F0 00 00 0E 01 00` / tape `55 81 01`) dumps are automatically detected, with full tape FSK speed tracking and 200-record checksum verification.
- **Web MIDI SysEx I/O** — receive dumps straight from hardware or [SM-87](https://github.com/rogerkl/sm-87), send organized banks back with DIN MIDI wire-speed pacing (`31250 baud`), plus HR-16 remote **Dump Request** (`07`) and **MIDI Test** (`09`).
- **Lossless Organizing & Renumbering**:
  - Drag and drop parts/patterns or songs to move/swap slots (`00–99`), or use the 10×10 slot picker (`#`).
  - **Auto-update song references** when moving, swapping, compacting, or sorting parts/patterns (toggleable).
  - **Optimize** (deduplicate parts/patterns with identical content and remap songs), **Compact** with optional starting slot offset (`00–99`), **Sort** (by Song Order, Name/Label, Length, or Events/Hits), and **Prune Unused**.
  - Full **Undo / Redo** (`Ctrl+Z` / `Ctrl+Y`) and live hardware RAM meter (MMT-8: 64,256 B; HR-16: 32,000 B).
- **Combine Multiple Dumps (Sources Drawer)**:
  - Load multiple `.syx` or `.wav` dumps into the **Sources** library.
  - Import individual parts/patterns, or **Import Song + Parts/Patterns** to copy a song along with all parts/patterns it references into free slots and automatically rewrite the song's steps to the new slot numbers (optionally reusing byte-identical existing slots).
  - Adopt the hardware system header (`0x200` B for MMT-8, `0x400` B for HR-16) from any loaded dump.
- **Song Editors**:
  - **MMT-8**: edit song name (14 ASCII chars), tempo, step order (drag & drop or arrows), part assignment, and per-step Track 1–8 mute masks.
  - **HR-16**: add/edit/reorder pattern steps (`00–99`) and tempo change steps (`46–200 BPM`, up to 255 steps).
  - Flags broken references to empty slots and includes a quick **Remap Part/Pattern (`old → new`)** tool for one song or all songs.
- **Inspectors, Preview & MIDI Export**:
  - **MMT-8 Part Viewer**: edit part name and Track 1–8 MIDI channel overrides losslessly, inspect notes on a color-coded **Piano Roll**, or browse all MIDI events (Notes, CC, PC, Pitch Bend, Aftertouch, SysEx).
  - **HR-16 Pattern Viewer**: visual **Drum Hit Grid** with dynamics (`0–7`) and full **16-Drum Kit Table** (supporting both HR-16 and HR-16:B voice lists).
  - **Preview Playback** via built-in **Web Audio** synth, **MIDI Out** to your assigned MIDI interface, or **Audio + MIDI**, with live song-step highlighting and Prev/Next (`⏮`/`⏭`) step skipping.
  - **Export `.mid`**: export any MMT-8 part (with selectable MIDI channels and tracks) or HR-16 pattern (with selectable output channel, header vs GM note mapping, and drum selection) as a Format 1 Standard MIDI File.

## Running Locally

Web MIDI and ES modules require serving over `http://localhost` (or `https://`):

```bash
python3 -m http.server 8000
```

Then open [http://localhost:8000](http://localhost:8000) in Chrome, Edge, Opera, or Firefox.

## Running Tests

```bash
node --test test/codecs.test.mjs
```

## Hardware Header Note

Real MMT-8 and HR-16 hardware store undocumented system bytes in their memory header (`0x000–0x1FF` on MMT-8, `0x000–0x3FF` on HR-16). MMHR preserves your dump's original header untouched when reorganizing and exporting. If you build a bank from scratch, load a dump from your own machine in **Sources** and click **Use Header** before sending back to hardware. For HR-16 exports, MMHR automatically includes an empty Song 99 (`03 00 FF`) when slot 99 is unused, as required by the HR-16 service manual.
