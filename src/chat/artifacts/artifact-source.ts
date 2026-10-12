/**
 * Pure helpers for artifact sources: fence stripping (final and streaming),
 * direction detection, and delta throttling.
 */

const ARABIC_SCRIPT_CHAR =
  /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;
const ARABIC_SCRIPT_CHARS =
  /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/g;
const LATIN_CHARS = /[A-Za-z]/g;
/** Letters Persian uses and Arabic does not: پ چ ژ گ ک ی */
const PERSIAN_ONLY_CHARS = /[پچژگکی]/;

/** Opening fence of a wrapper: no language, or the language of the whole file. */
const LEADING_FENCE = /^\s*```[ \t]*(?:html|markdown|md)?[ \t]*\n/i;
const TRAILING_FENCE = /\n?```[ \t]*\s*$/;

export type RtlLanguage = 'fa' | 'ar';

export function hasArabicScript(text: string): boolean {
  return ARABIC_SCRIPT_CHAR.test(text);
}

/** Visible text of an HTML source, for language detection. */
function visibleText(source: string): string {
  return source
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
}

/**
 * Persian or Arabic when Arabic-script letters outnumber Latin ones, else null.
 * Pass HTML or Markdown; tags are ignored.
 */
export function detectRtlLanguage(text: string): RtlLanguage | null {
  const sample = visibleText(text.slice(0, 50_000));
  const arabic = sample.match(ARABIC_SCRIPT_CHARS)?.length ?? 0;
  if (arabic === 0) return null;
  const latin = sample.match(LATIN_CHARS)?.length ?? 0;
  if (arabic < latin) return null;
  return PERSIAN_ONLY_CHARS.test(sample) ? 'fa' : 'ar';
}

export function rtlLanguageTag(language: RtlLanguage): string {
  return language === 'fa' ? 'fa-IR' : 'ar-SA';
}

/** Remove a Markdown code fence wrapped around the whole output. */
export function stripCodeFences(output: string): string {
  const trimmed = output.trim();
  // A document that merely starts with a code block keeps it: only strip when
  // the closing fence ends the output.
  if (LEADING_FENCE.test(trimmed) && TRAILING_FENCE.test(trimmed)) {
    return trimmed.replace(LEADING_FENCE, '').replace(TRAILING_FENCE, '').trim();
  }
  return trimmed;
}

/**
 * Final HTML: fences removed, and anything outside <!doctype …</html> dropped,
 * which also covers prose the model wrote around a fenced block.
 */
export function cleanHtmlSource(output: string): string {
  let html = stripCodeFences(output);
  const start = html.search(/<!doctype html|<html[\s>]/i);
  if (start > 0) html = html.slice(start);
  const end = html.toLowerCase().lastIndexOf('</html>');
  if (end !== -1) html = html.slice(0, end + '</html>'.length);
  return html.trim();
}

export function cleanMarkdownSource(output: string): string {
  return stripCodeFences(output);
}

/**
 * Strips a wrapping code fence while the source streams in, so the preview
 * never shows "```html". Holds back trailing whitespace and backticks until
 * it is clear they are not the closing fence.
 */
export class StreamingFenceStripper {
  private raw = '';
  private emitted = '';

  /** Append model output; returns the new text safe to show (may be empty). */
  push(chunk: string): string {
    this.raw += chunk;
    const visible = this.visible();
    if (visible === null || visible.length <= this.emitted.length) return '';
    const delta = visible.slice(this.emitted.length);
    this.emitted = visible;
    return delta;
  }

  /** Everything received so far, unprocessed. */
  get text(): string {
    return this.raw;
  }

  /** Text emitted so far. */
  get emittedText(): string {
    return this.emitted;
  }

  /**
   * The rest of the cleaned source, once the stream is done. Empty when the
   * cleaned source no longer extends what was shown (e.g. leading prose was cut).
   */
  finish(finalSource: string): string {
    if (!finalSource.startsWith(this.emitted)) return '';
    const delta = finalSource.slice(this.emitted.length);
    this.emitted = finalSource;
    return delta;
  }

  private visible(): string | null {
    let text = this.raw;
    const trimmedStart = text.trimStart();
    if (trimmedStart.length === 0) return null;
    if (trimmedStart.startsWith('`')) {
      const fence = text.match(LEADING_FENCE);
      if (fence) {
        text = text.slice(fence[0].length);
      } else if (!text.includes('\n')) {
        // Still reading what may be an opening fence line.
        return null;
      }
    }
    const heldBack = text.match(/\s*`{0,3}\s*$/);
    return heldBack ? text.slice(0, heldBack.index) : text;
  }
}

export interface ThrottledDeltaEmitter {
  push(delta: string): void;
  flush(): void;
  cancel(): void;
}

/** Coalesce deltas so at most one is sent per interval. */
export function createThrottledDeltaEmitter(
  send: (delta: string) => void,
  intervalMs: number,
  now: () => number = Date.now,
): ThrottledDeltaEmitter {
  let pending = '';
  let lastSentAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const flush = (): void => {
    clearTimer();
    if (!pending) return;
    const delta = pending;
    pending = '';
    lastSentAt = now();
    send(delta);
  };

  return {
    push(delta: string): void {
      if (!delta) return;
      pending += delta;
      const wait = intervalMs - (now() - lastSentAt);
      if (wait <= 0) {
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, wait);
      }
    },
    flush,
    cancel(): void {
      clearTimer();
      pending = '';
    },
  };
}

/** Byte length of a UTF-8 string. */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}
