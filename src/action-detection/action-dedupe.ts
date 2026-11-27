/**
 * Deterministic duplicate checks for detected meeting actions. The model is
 * told not to repeat itself, but nothing guarantees it, so every pass runs its
 * output through these before writing a row.
 */

/** The parts of an action that say whether two actions are the same thing. */
export interface ActionFingerprint {
  intent: string;
  title: string;
  quote: string;
  segmentId: string | null;
}

/** What the final pass needs to know about a row already on the meeting. */
export interface ExistingActionState {
  status: string;
  result: unknown;
  executedAt: Date | null;
  /** Set by transcript passes; null on a row made from a hand-picked selection. */
  overviewRef: string | null;
  createdAt: Date;
  /** Equal to createdAt until anything updates the row (a dismiss, a Flow handoff). */
  updatedAt: Date;
}

/**
 * A quote shorter than this (after normalizing) is too generic to call
 * another quote a duplicate just because it contains it ("yes", "okay").
 */
const MIN_QUOTE_CONTAINMENT_LENGTH = 12;

/** Lowercase, punctuation and symbols turned into spaces, whitespace collapsed. */
export function normalizeActionText(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Words of a title that carry meaning: four letters or more. */
function significantWords(title: string): Set<string> {
  return new Set(normalizeActionText(title).split(' ').filter((word) => word.length >= 4));
}

/** More than half of the shorter title's significant words appear in the other. */
function titlesOverlap(a: string, b: string): boolean {
  const wordsA = significantWords(a);
  const wordsB = significantWords(b);
  const [shorter, longer] = wordsA.size <= wordsB.size ? [wordsA, wordsB] : [wordsB, wordsA];
  if (shorter.size === 0) return false;
  const shared = [...shorter].filter((word) => longer.has(word)).length;
  return shared / shorter.size > 0.5;
}

/**
 * Two actions are the same when they share an intent and a normalized title,
 * share an intent and an anchored segment and their titles mostly overlap, or
 * one normalized quote contains the other. Two different promises made in one
 * utterance share a segment but not a title, so both are kept.
 */
export function isDuplicateAction(a: ActionFingerprint, b: ActionFingerprint): boolean {
  if (a.intent === b.intent) {
    const titleA = normalizeActionText(a.title);
    if (titleA !== '' && titleA === normalizeActionText(b.title)) return true;
    if (a.segmentId !== null && a.segmentId === b.segmentId && titlesOverlap(a.title, b.title)) {
      return true;
    }
  }
  const quoteA = normalizeActionText(a.quote);
  const quoteB = normalizeActionText(b.quote);
  const [shorter, longer] = quoteA.length <= quoteB.length ? [quoteA, quoteB] : [quoteB, quoteA];
  return shorter.length >= MIN_QUOTE_CONTAINMENT_LENGTH && longer.includes(shorter);
}

/**
 * Keeps the items that duplicate neither an existing action nor an item
 * earlier in the same batch. The first of a group of duplicates wins.
 */
export function dedupeActions<T>(
  items: readonly T[],
  existing: readonly ActionFingerprint[],
  fingerprint: (item: T) => ActionFingerprint,
): T[] {
  const seen: ActionFingerprint[] = [...existing];
  const kept: T[] = [];
  for (const item of items) {
    const print = fingerprint(item);
    if (seen.some((other) => isDuplicateAction(print, other))) continue;
    seen.push(print);
    kept.push(item);
  }
  return kept;
}

/**
 * Whether the final pass may delete and redetect this row: a transcript pass
 * wrote it and nobody has touched it since. A row the user made from a
 * selection is never replaced, and neither is one that was ever updated,
 * such as a PENDING action item handed to Flow (the handoff bumps updatedAt,
 * and Flow later marks the row filed by its id). The final pass's DELETE
 * repeats these checks in SQL, so a row touched after the pass read it stays.
 */
export function isReplaceableAction(row: ExistingActionState): boolean {
  return (
    row.overviewRef != null &&
    row.status === 'PENDING' &&
    row.result == null &&
    row.executedAt == null &&
    row.updatedAt.getTime() === row.createdAt.getTime()
  );
}
