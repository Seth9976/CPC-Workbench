// Small DOM helpers for the status bar and banners; kept separate from
// main.js's wiring/bootstrap logic so that logic stays easy to follow.
export class Ui {
  constructor() {
    this.romBanner = document.getElementById('rom-banner');
    this.errorBanner = document.getElementById('error-banner');
    this.statusModel = document.getElementById('status-model');
    this.statusKeyboard = document.getElementById('status-keyboard');
    this.statusFps = document.getElementById('status-fps');
    this.statusPacing = document.getElementById('status-pacing');
    this.statusSpeed = document.getElementById('status-speed');
    this.statusCpu = document.getElementById('status-cpu');
    this.statusIo = document.getElementById('status-io');
    this.statusCrtc = document.getElementById('status-crtc');
    this.statusGateArray = document.getElementById('status-gatearray');
    this.statusSegments = document.getElementById('status-segments');
  }

  showRomBanner(modelLabel, { canUseCartridge = false, cartridgeOnly = false } = {}) {
    this.romBanner.textContent = cartridgeOnly
      ? `Load a cartridge for the ${modelLabel} via Machine > Cartridge to start.`
      : canUseCartridge
      ? `Load required ROMs for ${modelLabel} via Machine > System ROMs, or a cartridge via Machine > Cartridge, to start.`
      : `Load required ROMs for ${modelLabel} via Machine > System ROMs to start.`;
    this.romBanner.hidden = false;
  }

  hideRomBanner() {
    this.romBanner.hidden = true;
  }

  showError(message) {
    this.errorBanner.textContent = message;
    this.errorBanner.title = 'Click to dismiss';
    this.errorBanner.hidden = false;
    this.errorBanner.onclick = () => this.hideError();
  }

  hideError() {
    this.errorBanner.hidden = true;
  }

  setModelLabel(text) { this.statusModel.textContent = `Model: ${text}`; }
  setKeyboardLabel(text) { this.statusKeyboard.textContent = `Keyboard: ${text}`; }
  setFps(fps) { this.statusFps.textContent = `FPS: ${fps}`; }
  // Next to FPS: what to ask a user who reports dropped frames (counted
  // since start-up, after its first 2 s; the span's title explains each figure).
  setPacingStats({ unshown, lostMs, maxGapMs, refreshHz, coreMs, drawMs, busyMs, busyMaxMs }) {
    const ms = (v) => (v === null ? '--' : v.toFixed(1));
    this.statusPacing.textContent =
      `Dropped: ${unshown} · Lost: ${Math.round(lostMs)} ms · Gap: ${Math.round(maxGapMs)} ms` +
      ` · Refresh: ${Math.round(refreshHz)} Hz · Core: ${ms(coreMs)} ms · Draw: ${ms(drawMs)} ms` +
      ` · Busy: ${Math.round(busyMs)}/${Math.round(busyMaxMs)} ms`;
  }
  // Debug > Speed: shown only off 100%.
  setSpeed(percent) {
    this.statusSpeed.textContent = `Speed: ${percent}%`;
    this.statusSpeed.hidden = percent === 100;
  }

  // HALT with interrupts enabled (iff1) is normal, healthy idling -- most
  // CPC programs sit in a HALT loop between interrupts. HALT with iff1=false
  // is a genuine deadlock: nothing can ever wake the CPU (the only NMI on a
  // CPC is a Multiface II's Stop button), so distinguishing the two is the whole point of this
  // readout -- a real hang shows as the second case, not just "halted".
  setCpuStatus({ pc, halted, iff1, pcRangeMin, pcRangeMax, lowerRomEnabled, loopBytes }) {
    const hex = (n) => `$${n.toString(16).padStart(4, '0')}`;
    const hex2 = (n) => n.toString(16).padStart(2, '0');
    const rom = lowerRomEnabled ? 'lower ROM' : 'RAM';
    if (halted && !iff1) {
      this.statusCpu.textContent = `CPU: DEADLOCKED at ${hex(pc)} (halted, interrupts off, ${rom})`;
    } else if (halted) {
      this.statusCpu.textContent = `CPU: idle at ${hex(pc)} (halted, waiting for interrupt, ${rom})`;
    } else {
      const range = pcRangeMin != null && pcRangeMax != null
        ? ` [last ~1s: ${hex(pcRangeMin)}-${hex(pcRangeMax)}]`
        : '';
      // A busy loop with interrupts silently disabled (IFF1=false) never
      // shows as HALT+DI ("DEADLOCKED" above) since it's spinning via a
      // plain jump, not HALT -- surface it here too, since it's the same
      // underlying bug class (something disabled interrupts and never
      // re-enabled them) just without the HALT opcode to catch it.
      const irq = iff1 ? 'IRQ on' : 'IRQ OFF';
      // Raw bytes of a narrow (<=32 byte) PC range -- lets a stuck-but-
      // running busy-loop be read by eye (IN/OUT ports, CP/JR targets)
      // instead of guessed at, the same evidence-first approach used for
      // every FDC diagnostic this session.
      const loop = loopBytes ? ` loop bytes: ${loopBytes.map(hex2).join(' ')}` : '';
      this.statusCpu.textContent = `CPU: running at ${hex(pc)}${range} (${irq}, ${rom})${loop}`;
    }
  }

  // Pairs with setCpuStatus()'s PC-range: whichever port dominates I/O
  // traffic over the last ~1s window (see Machine.getTopIoAccess()) is
  // almost always exactly what a tight busy-loop is polling.
  setIoStatus(top) {
    if (!top || top.count === 0) {
      this.statusIo.textContent = 'IO: --';
      return;
    }
    const portHex = `&${top.port.toString(16).padStart(4, '0')}`;
    this.statusIo.textContent = `IO: ${top.kind} ${portHex} x${top.count}/s`;
  }

  // Raw CRTC register file plus which register is being rewritten most
  // often over the last ~1s -- lets a raster-split/flicker report be
  // checked against real register values instead of assumed (e.g. whether
  // a game reprograms R3's sync-width nibbles, which this emulator's CRTC
  // partly ignores per its UM6845R-specific VSYNC-width modelling).
  setCrtcStatus({ regs, topReg }) {
    const hex = (n) => n.toString(16).padStart(2, '0');
    const shown = [0, 1, 2, 3, 4, 5, 6, 7, 9].map((i) => `R${i}=${hex(regs[i])}`).join(' ');
    const writeInfo = topReg ? ` (R${topReg.reg} x${topReg.count}/s)` : '';
    this.statusCrtc.textContent = `CRTC: ${shown}${writeInfo}`;
  }

  // Two-part diagnostic for a reported flicker with an unchanging CRTC
  // config (see setCrtcStatus()): mode-select write counts show whether the
  // game is switching screen modes at all (and to what), and the per-frame
  // pixel-diff count is the decisive check for "is the emulated PICTURE
  // itself genuinely different every frame" (large, non-zero every frame)
  // vs. "something downstream of the emulation core, e.g. canvas/blit"
  // (near-zero, meaning consecutive completed frames actually agree).
  setGateArrayStatus({ screenMode, modeWriteCounts, lastFrameDiffPixels, totalPixels, lastFrameMode0Range, distinctMode0Ranges, lastFrameInterruptAckScanlines, lastFrameVsyncScanline, inkWriteHistory, modeWriteHistory, coalescedInterruptScanlines }) {
    const modes = Object.entries(modeWriteCounts)
      .map(([mode, count]) => `${mode}:x${count}/s`)
      .join(' ');
    const modeInfo = modes ? ` (writes ${modes})` : '';
    const pct = totalPixels ? ((lastFrameDiffPixels / totalPixels) * 100).toFixed(1) : '0.0';
    // distinctMode0Ranges >1 over the ~1s window means the mode-0 region's
    // scanline boundaries moved between frames (jitter) rather than staying
    // fixed -- the direct test for "is a timing mechanism landing on a
    // different raster line each time."
    const rangeInfo = lastFrameMode0Range
      ? ` mode0=rows${lastFrameMode0Range.min}-${lastFrameMode0Range.max}(${distinctMode0Ranges}distinct/s)`
      : '';
    // The decisive check for "is the CPU missing/delaying interrupts": a
    // synthetic (no-CPU) test proved the raw request cadence is perfectly
    // stable, so if THIS count/list varies frame to frame in live gameplay,
    // the CPU itself is servicing a different number of interrupts (or at
    // different scanlines) some frames -- not the gate array's own timing.
    // Each ack is tagged with which mechanism generated it -- 'natural' (the
    // 52-HSYNC counter) or 'vsync-resync' (the 32/52 check 2 HSYNCs after
    // VSYNC starts) -- so a suspiciously close pair of acks (e.g. 4
    // scanlines apart near frame end) can be checked against the VSYNC
    // scanline itself instead of guessed at: if the natural fire lands just
    // before VSYNC's 2-HSYNC check point, the freshly-reset counter always
    // reads as "<32" and a second interrupt is forced almost immediately.
    const acks = lastFrameInterruptAckScanlines
      ? ` acks=${lastFrameInterruptAckScanlines.length}[${lastFrameInterruptAckScanlines.map((a) => `${a.scanline}${a.source === 'vsync-resync' ? 'v' : ''}`).join(',')}]`
      : '';
    const vsyncInfo = lastFrameVsyncScanline != null ? ` vsync@${lastFrameVsyncScanline}` : '';
    // Inline (not hover-only -- a tooltip is awkward to capture in a
    // screenshot) summary of the last few "set colour for selected pen"
    // writes, so a localized every-frame colour flip (e.g. one sprite pen
    // alternating between two very different hues) can be checked against
    // what the game is actually telling the gate array to do -- a
    // legitimate ink-cycle effect using two intentionally close hardware
    // colour numbers looks very different here than a bug feeding it wildly
    // wrong or rapidly-changing values. Capped to the last 4 (most recent
    // last) to keep the always-visible line from growing unbounded.
    // pc (the address right after the OUT that made this write) lets a
    // correct-vs-corrupted comparison tell "same call site, just landed at
    // a different scanline" (pure timing variance) apart from "a genuinely
    // different piece of code did this" (a real code-path divergence).
    const hex4 = (n) => `$${n.toString(16).padStart(4, '0')}`;
    const inkInfo = inkWriteHistory && inkWriteHistory.length
      ? ` ink=[${inkWriteHistory.slice(-4).map((w) => `pen${w.pen}=hw${w.hwColour}@${w.scanline}${w.pc != null ? `(${hex4(w.pc)})` : ''}`).join(',')}]`
      : '';
    // Unlike a single pen's colour, a MODE switch landing on the wrong side
    // of a raster boundary flips an entire region between two totally
    // different pixel decodings at once -- the direct check for a "whole
    // region is 100% correct or 100% corrupted, no in-between" symptom
    // (reported live for Skate Crazy's menu), as opposed to Strider's
    // localized single-pen flicker.
    const modeHistInfo = modeWriteHistory && modeWriteHistory.length
      ? ` modeHist=[${modeWriteHistory.slice(-6).map((w) => `${w.mode}@${w.scanline}${w.pc != null ? `(${hex4(w.pc)})` : ''}`).join(',')}]`
      : '';
    // Direct evidence of a REAL missed/coalesced interrupt (as opposed to
    // inferring one from a gap in the ack-scanline list) -- see
    // GateArray._trackCoalescedInterrupt()'s comment. Any entry here means a
    // per-interrupt-triggered effect (a mode switch, a colour write) that
    // frame will land one whole interrupt interval later than usual.
    const coalescedInfo = coalescedInterruptScanlines && coalescedInterruptScanlines.length
      ? ` MISSED=${coalescedInterruptScanlines.length}[${coalescedInterruptScanlines.join(',')}]`
      : '';
    this.statusGateArray.textContent = `GA: mode=${screenMode}${modeInfo} Δpx=${lastFrameDiffPixels}/${totalPixels} (${pct}%)${rangeInfo}${acks}${vsyncInfo}${inkInfo}${modeHistInfo}${coalescedInfo}`;
  }

  // Per-interrupt-interval instruction "fingerprint" (rolling hash + count
  // of every PC fetched between two interrupt acceptances -- see
  // Machine._pushInstructionSegment()'s comment). Comparing this list's Nth
  // entry between a screenshot where a raster boundary landed cleanly and
  // one where it jittered is the direct test for "did the game run
  // genuinely different code that frame" (different hash/count) vs "same
  // code, but our own cumulative Z80 timing drifted a few T-states by the
  // time it got there" (identical hash/count both times).
  setSegmentStatus(instructionSegmentHistory) {
    if (!instructionSegmentHistory || !instructionSegmentHistory.length) {
      this.statusSegments.textContent = 'SEG: --';
      return;
    }
    const segs = instructionSegmentHistory
      .map((s) => `${s.count}@${s.scanline}#${(s.hash & 0xffff).toString(16).padStart(4, '0')}`)
      .join(',');
    this.statusSegments.textContent = `SEG: [${segs}]`;
  }
}
