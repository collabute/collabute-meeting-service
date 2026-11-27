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
  id: string;
  status: string;
  result: unknown;
  executedAt: Date | null;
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

/**
 * Two actions are the same when they share an intent and a normalized title,
 * share an intent and the transcript segment they are anchored to, or one
 * normalized quote contains the other.
 */
export function isDuplicateAction(a: ActionFingerprint, b: ActionFingerprint): boolean {
  const sameIntent = a.intent === b.intent;
  if (sameIntent) {
    const titleA = normalizeActionText(a.title);
    if (titleA !== '' && titleA === normalizeActionText(b.title)) return true;
    if (a.segmentId !== null && a.segmentId === b.segmentId) return true;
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
 * Whether the final pass may delete and redetect this row: it is still a
 * suggestion nobody acted on (PENDING, no result, never executed) and is not
 * held by something outside the table, such as an open Flow handoff.
 */
export function isReplaceableAction(
  row: ExistingActionState,
  heldIds: ReadonlySet<string>,
): boolean {
  return (
    row.status === 'PENDING' &&
    row.result == null &&
    row.executedAt == null &&
    !heldIds.has(row.id)
  );
}
