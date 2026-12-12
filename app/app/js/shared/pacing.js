// Wall-clock pacing for main.js's frame loop. Pure: stays JS when the core
// is WebAssembly.

export const FRAME_MS = 1000 / 50; // 20ms per emulated frame, independent of display refresh rate
// Cap so a backgrounded/stalled tab doesn't burst-run on refocus. 8 frames
// (160ms): a short hiccup (a GC, a busy tool window, a missed rAF) is caught
// up rather than lost, which at 4 (80ms) made the FPS counter dip to 47-49.
export const MAX_CATCHUP_FRAMES = 8;
// A tick this close to a frame boundary (as a fraction of a frame) runs the
// frame early, leaving the accumulator a little below zero. rAF timestamps
// wobble by a millisecond or two, so on a 50 Hz display (one tick per frame)
// a plain floor() ran 0 frames on a tick that came slightly early and 2 on
// the next: the first of those two was never shown. The slack keeps one
// frame per tick there; long-run timing is unchanged (the accumulator
// carries the difference), and it can't make a tick run 2 frames that
// wouldn't have anyway.
export const EARLY_SLACK = 0.1;

// Pure wall-clock pacing helper for main.js's requestAnimationFrame loop.
// rAF fires at the display's actual refresh rate (commonly 60Hz, sometimes
// more) -- not the CPC's fixed 50Hz -- so calling runFrame() once per rAF
// callback previously ran the whole machine (CPU, interrupts, PSG) up to
// ~20% too fast on a 60Hz screen, uniformly speeding up and pitching up all
// audio. This accumulates real elapsed time and reports how many 20ms
// emulated frames should run to catch back up, clamping the accumulator so
// a stalled/backgrounded tab doesn't fire a huge burst of frames on return.
// lostMs: wall-clock time the clamp threw away (emulated time lost).
export function computeFramesToRun(acc, elapsedMs, frameMs = FRAME_MS, maxFrames = MAX_CATCHUP_FRAMES) {
  const total = acc + elapsedMs;
  let newAcc = Math.min(total, frameMs * maxFrames);
  const lostMs = total - newAcc;
  const framesToRun = Math.floor(newAcc / frameMs + EARLY_SLACK);
  newAcc -= framesToRun * frameMs;
  return { framesToRun, acc: newAcc, lostMs };
}
