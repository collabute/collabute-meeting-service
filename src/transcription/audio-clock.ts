/** Audio older than this, behind the newest chunk, is no longer looked up. */
const CLOCK_RETENTION_AUDIO_MS = 10 * 60 * 1000;
/**
 * A chunk stamped within this of where the previous span runs on extends that
 * span, so send-time jitter from older desktops doesn't break up the clock.
 */
const MERGE_TOLERANCE_MS = 50;

interface ClockSpan {
  startAudioMs: number;
  endAudioMs: number;
  capturedAtMs: number;
}

/**
 * Maps a position in the audio sent to a provider back to the wall-clock time
 * that audio was captured, using the timestamp of the chunk that carried it.
 * Dropped chunks and send delays then move only the audio they touch, instead
 * of shifting everything after them as a first-chunk-plus-samples clock does.
 */
export class AudioClock {
  private spans: ClockSpan[] = [];

  append(startAudioMs: number, endAudioMs: number, capturedAtMs: number): void {
    const last = this.spans.at(-1);
    if (
      last &&
      Math.abs(startAudioMs - last.endAudioMs) <= MERGE_TOLERANCE_MS &&
      Math.abs(capturedAtMs - (last.capturedAtMs + startAudioMs - last.startAudioMs)) <=
        MERGE_TOLERANCE_MS
    ) {
      last.endAudioMs = endAudioMs;
    } else {
      this.spans.push({ startAudioMs, endAudioMs, capturedAtMs });
    }
    const cutoff = endAudioMs - CLOCK_RETENTION_AUDIO_MS;
    const stale = this.spans.findIndex((span) => span.endAudioMs >= cutoff);
    if (stale > 0) this.spans = this.spans.slice(stale);
  }

  /** Wall-clock ms of the sample at `audioMs`, or null before any audio was appended. */
  toEpochMs(audioMs: number): number | null {
    if (this.spans.length === 0) return null;
    let low = 0;
    let high = this.spans.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (this.spans[middle]!.startAudioMs <= audioMs) low = middle;
      else high = middle - 1;
    }
    const span = this.spans[low]!;
    return span.capturedAtMs + audioMs - span.startAudioMs;
  }
}
