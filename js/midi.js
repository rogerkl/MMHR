/**
 * Web MIDI SysEx transport for Alesis MMT-8 & HR-16.
 * Based on wmsyx's proven Web MIDI receive/send architecture:
 * - Collects multi-packet SysEx messages while ignoring interleaved real-time bytes (0xF8..0xFF)
 * - Uses a Web Worker timer so sends aren't throttled in background tabs
 * - Supports DIN MIDI wire-speed pacing (31250 baud ≈ 0.32 ms/byte) and post-F7 pause
 * - Supports HR-16 dump request (F0 00 00 0E 01 07 F7) and MIDI test (F0 00 00 0E 01 09 00 F7)
 */

import { HR16_MIDI_TEST, HR16_REQUEST_DUMP, detectDevice } from "./sysex.js";

function createSleep() {
  try {
    if (typeof Worker === "undefined" || typeof Blob === "undefined") {
      throw new Error("No Worker");
    }
    const src = "onmessage = e => setTimeout(() => postMessage(e.data.id), e.data.ms);";
    const worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    const pending = new Map();
    let nextId = 0;
    worker.onmessage = (e) => {
      pending.get(e.data)?.();
      pending.delete(e.data);
    };
    worker.onerror = () => {
      for (const done of pending.values()) done();
      pending.clear();
    };
    return (ms) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        worker.postMessage({ id, ms });
      });
  } catch {
    return (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  }
}

const sleep = createSleep();

export class MidiManager {
  constructor() {
    this.access = null;
    this.available = typeof navigator !== "undefined" && typeof navigator.requestMIDIAccess === "function";
    this.error = null;

    this.rxInput = null;
    this.rxPartial = null;
    this.rxMessages = [];
    this.rxBytes = 0;

    this.sending = false;
    this.aborted = false;

    this.onPortsChange = null;
    this.onLog = null;
    this.onRxProgress = null;
    this.onSysexReceived = null; // (Uint8Array msg, device) => void
    this.onSendProgress = null;
  }

  log(text) {
    if (this.onLog) this.onLog(text);
  }

  async init() {
    if (!this.available) {
      this.error =
        "Web MIDI is not available in this browser (use Chrome, Edge, Opera, or Firefox over https:// or http://localhost).";
      return false;
    }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: true });
      this.error = null;
      this.access.onstatechange = () => {
        if (this.rxInput && !this.access.inputs.has(this.rxInput.id)) {
          this.log("MIDI input disconnected — receive stopped.");
          this.stopReceive();
        }
        if (this.onPortsChange) this.onPortsChange();
      };
      if (this.onPortsChange) this.onPortsChange();
      return true;
    } catch (e) {
      this.error = `Could not obtain MIDI SysEx permission: ${e.message || e.name}`;
      return false;
    }
  }

  getInputs() {
    return this.access ? [...this.access.inputs.values()] : [];
  }

  getOutputs() {
    return this.access ? [...this.access.outputs.values()] : [];
  }

  startReceive(inputId) {
    if (!this.access) return false;
    const input = this.access.inputs.get(inputId);
    if (!input) return false;
    this.stopReceive();
    this.rxInput = input;
    this.rxPartial = null;
    input.onmidimessage = (e) => this._handleMidiMessage(e);
    this.log(`Listening for SysEx on "${input.name}"…`);
    if (this.onRxProgress) this.onRxProgress(this.getRxStatus());
    return true;
  }

  stopReceive() {
    if (this.rxInput) {
      this.rxInput.onmidimessage = null;
      this.rxInput = null;
    }
    this.rxPartial = null;
    if (this.onRxProgress) this.onRxProgress(this.getRxStatus());
  }

  clearReceived() {
    this.rxMessages = [];
    this.rxBytes = 0;
    this.rxPartial = null;
    if (this.onRxProgress) this.onRxProgress(this.getRxStatus());
  }

  getRxStatus() {
    return {
      listening: Boolean(this.rxInput),
      inputName: this.rxInput?.name || "",
      count: this.rxMessages.length,
      bytes: this.rxBytes,
      inFlightBytes: this.rxPartial ? this.rxPartial.length : 0,
    };
  }

  _handleMidiMessage(e) {
    const data = e.data;
    for (let i = 0; i < data.length; i++) {
      const b = data[i];
      if (b === 0xf0) {
        this.rxPartial = [b];
      } else if (!this.rxPartial) {
        continue;
      } else if (b === 0xf7) {
        this.rxPartial.push(b);
        const msg = Uint8Array.from(this.rxPartial);
        this.rxMessages.push(msg);
        this.rxBytes += msg.length;
        this.rxPartial = null;

        // Check for HR-16 MIDI test response: F0 00 00 0E 01 09 01 F7
        if (
          msg.length === 8 &&
          msg[1] === 0x00 &&
          msg[2] === 0x00 &&
          msg[3] === 0x0e &&
          msg[4] === 0x01 &&
          msg[5] === 0x09 &&
          msg[6] === 0x01
        ) {
          this.log("HR-16 MIDI test response received (OK!).");
        } else {
          const dev = detectDevice(msg);
          this.log(
            `Received SysEx (${msg.length.toLocaleString()} bytes)${dev ? ` — detected ${dev.toUpperCase()}` : ""}`
          );
          if (this.onSysexReceived) this.onSysexReceived(msg, dev);
        }
      } else if (b >= 0xf8) {
        continue; // Real-time byte (clock / active sensing)
      } else if (b & 0x80) {
        this.rxPartial = null; // Unexpected status byte aborts message
      } else {
        this.rxPartial.push(b);
      }
    }
    if (this.onRxProgress) this.onRxProgress(this.getRxStatus());
  }

  async sendShortCommand(outputId, bytes, label = "command") {
    if (!this.access) throw new Error("MIDI not initialized");
    const output = this.access.outputs.get(outputId);
    if (!output) throw new Error("Selected MIDI output port is not available");
    await output.open();
    output.send(bytes);
    this.log(`Sent ${label} (${bytes.length} bytes) to "${output.name}".`);
  }

  async requestHr16Dump(outputId) {
    return this.sendShortCommand(outputId, HR16_REQUEST_DUMP, "HR-16 Dump Request");
  }

  async sendHr16MidiTest(outputId) {
    return this.sendShortCommand(outputId, HR16_MIDI_TEST, "HR-16 MIDI Test");
  }

  /**
   * Send one or more SysEx messages cleanly to a MIDI output port.
   * For a single large Alesis bulk dump, sends in chunked/paced timing or as one message
   * with optional DIN wire-speed wait so the user sees accurate transmission progress.
   */
  async sendSysex(outputId, sysexMsg, { delayMs = 60, wirePacing = true } = {}) {
    if (!this.access) throw new Error("MIDI not initialized");
    const output = this.access.outputs.get(outputId);
    if (!output) throw new Error("Selected MIDI output port is not available");

    const messages = Array.isArray(sysexMsg) ? sysexMsg : [sysexMsg];
    this.sending = true;
    this.aborted = false;

    const totalBytes = messages.reduce((sum, m) => sum + m.length, 0);
    this.log(
      `Sending ${totalBytes.toLocaleString()} bytes (${messages.length} SysEx message${messages.length === 1 ? "" : "s"}) to "${output.name}"…`
    );

    let sentBytes = 0;
    try {
      await output.open();
      for (let i = 0; i < messages.length; i++) {
        if (this.aborted) break;
        const msg = messages[i];
        output.send(msg);
        sentBytes += msg.length;

        const wireMs = wirePacing ? msg.length * 0.32 : 0;
        const pauseMs = i < messages.length - 1 ? delayMs : 0;
        const totalWait = wireMs + pauseMs;

        if (totalWait > 150) {
          // Smooth progress bar tick during DIN wire transmission
          const start = performance.now();
          while (!this.aborted) {
            const elapsed = performance.now() - start;
            const frac = Math.min(1, elapsed / totalWait);
            if (this.onSendProgress) {
              this.onSendProgress({
                sending: true,
                progress: (sentBytes - msg.length + msg.length * frac) / totalBytes,
                text: `Transmitting… ${Math.round(frac * 100)}% (${Math.round(elapsed / 1000)}s / ${Math.ceil(totalWait / 1000)}s)`,
              });
            }
            if (frac >= 1) break;
            await sleep(Math.min(100, totalWait - elapsed));
          }
        } else {
          if (this.onSendProgress) {
            this.onSendProgress({
              sending: true,
              progress: sentBytes / totalBytes,
              text: `Sent ${sentBytes.toLocaleString()} / ${totalBytes.toLocaleString()} bytes`,
            });
          }
          if (totalWait > 0) await sleep(totalWait);
        }
      }

      if (this.aborted) {
        this.log("MIDI send aborted.");
        if (this.onSendProgress) {
          this.onSendProgress({ sending: false, progress: 0, text: "Aborted.", err: true });
        }
        return false;
      }
      this.log("MIDI send complete.");
      if (this.onSendProgress) {
        this.onSendProgress({
          sending: false,
          progress: 1,
          text: `Done — sent ${totalBytes.toLocaleString()} bytes.`,
          ok: true,
        });
      }
      return true;
    } catch (e) {
      this.log(`MIDI send error: ${e.message || e.name}`);
      if (this.onSendProgress) {
        this.onSendProgress({
          sending: false,
          progress: 0,
          text: `Send failed: ${e.message || e.name}`,
          err: true,
        });
      }
      throw e;
    } finally {
      this.sending = false;
    }
  }

  abortSend() {
    this.aborted = true;
  }
}
