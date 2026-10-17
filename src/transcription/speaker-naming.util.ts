import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';

export interface SpeakerNameProposal {
  label: string;
  name: string | null;
  evidence: string | null;
  confidence: number;
}

const MIN_PROPOSAL_CONFIDENCE = 0.75;
const MAX_NAME_LENGTH = 80;
const MIN_EVIDENCE_LENGTH = 8;
const NEXT_VOICE_WINDOW_LINES = 40;
const DOMINANT_SPEECH_SHARE = 0.8;
const LINE_PATTERN = /^((?:me|room|unknown|them-\d+))(?: \([^)]*\))?: (.*)$/u;

interface NamingLine {
  label: string;
  text: string;
}

function normalizeName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

function normalizeForSearch(value: string): string {
  return normalizeName(value)
    .toLocaleLowerCase()
    .replace(/[\u2018\u2019]/gu, "'");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function containsWord(haystack: string, word: string): boolean {
  if (!word) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(word)}($|[^\\p{L}\\p{N}])`, 'u').test(
    haystack,
  );
}

function firstToken(value: string): string {
  return value.split(' ')[0] ?? '';
}

function isValidName(name: string): boolean {
  return Boolean(name) && name.length <= MAX_NAME_LENGTH && !name.includes('@');
}

export function uniqueNames(names: Array<string | null | undefined>): string[] {
  const byKey = new Map<string, string>();
  for (const value of names) {
    if (!value) continue;
    const name = normalizeName(value);
    if (!isValidName(name)) continue;
    const key = name.toLocaleLowerCase();
    if (!byKey.has(key)) byKey.set(key, name);
  }
  return [...byKey.values()];
}

export function unnamedRemoteLabels(chunks: StoredTranscriptChunk[]): string[] {
  const named = new Set<string>();
  const labels = new Set<string>();
  for (const chunk of chunks) {
    if (!chunk.speaker.startsWith('them-')) continue;
    labels.add(chunk.speaker);
    if (chunk.speakerDisplayName?.trim()) named.add(chunk.speaker);
  }
  return [...labels].filter((label) => !named.has(label)).sort();
}

export function dominantRemoteLabel(
  chunks: StoredTranscriptChunk[],
  labels: string[],
): string | null {
  if (labels.length === 1) return labels[0] ?? null;
  const wanted = new Set(labels);
  const chars = new Map<string, number>();
  let total = 0;
  for (const chunk of chunks) {
    if (!wanted.has(chunk.speaker)) continue;
    const length = chunk.text.trim().length;
    chars.set(chunk.speaker, (chars.get(chunk.speaker) ?? 0) + length);
    total += length;
  }
  if (total === 0) return null;
  const [label, count] = [...chars.entries()].sort((left, right) => right[1] - left[1])[0] ?? [];
  return label && count !== undefined && count / total >= DOMINANT_SPEECH_SHARE ? label : null;
}

export function buildNamingTranscript(
  chunks: StoredTranscriptChunk[],
  ownerName: string | null,
  maxChars: number,
): string {
  const lines = chunks.map((chunk) => {
    const knownName =
      chunk.speakerDisplayName?.trim() || (chunk.speaker === 'me' ? ownerName : null);
    const speaker = knownName ? `${chunk.speaker} (${knownName})` : chunk.speaker;
    return `${speaker}: ${chunk.text.trim().replace(/\s+/gu, ' ')}`;
  });
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  const headBudget = Math.floor(maxChars * 0.6);
  const tailBudget = maxChars - headBudget;
  const head: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > headBudget) break;
    head.push(line);
    used += line.length + 1;
  }
  const tail: string[] = [];
  used = 0;
  for (let index = lines.length - 1; index >= head.length; index -= 1) {
    const line = lines[index]!;
    if (used + line.length + 1 > tailBudget) break;
    tail.unshift(line);
    used += line.length + 1;
  }
  return [...head, '[...]', ...tail].join('\n');
}

function parseNamingLines(transcript: string): NamingLine[] {
  const lines: NamingLine[] = [];
  for (const raw of transcript.split('\n')) {
    const match = LINE_PATTERN.exec(raw);
    if (match) lines.push({ label: match[1]!, text: normalizeForSearch(match[2]!) });
  }
  return lines;
}

function stripSpeakerPrefix(evidence: string): string {
  const match = LINE_PATTERN.exec(normalizeName(evidence));
  return normalizeForSearch(match ? match[2]! : evidence);
}

function resolveCandidate(name: string, candidates: string[]): string | null {
  const nameKey = name.toLocaleLowerCase();
  const exact = candidates.find((candidate) => candidate.toLocaleLowerCase() === nameKey);
  if (exact) return exact;
  const sameFirstName = candidates.filter(
    (candidate) => firstToken(candidate.toLocaleLowerCase()) === firstToken(nameKey),
  );
  return sameFirstName.length === 1 ? sameFirstName[0]! : null;
}

export function acceptSpeakerNames(
  proposals: SpeakerNameProposal[],
  input: {
    labels: string[];
    candidates: string[];
    transcript: string;
    excludedNames?: string[];
  },
): Map<string, string> {
  const labels = new Set(input.labels);
  const lines = parseNamingLines(input.transcript);
  const excluded = new Set(
    (input.excludedNames ?? []).map((name) => normalizeName(name).toLocaleLowerCase()),
  );
  const accepted = new Map<string, string>();
  const usedNames = new Set<string>();

  const ordered = [...proposals].sort((left, right) => right.confidence - left.confidence);
  for (const proposal of ordered) {
    if (!labels.has(proposal.label) || accepted.has(proposal.label)) continue;
    if (!proposal.name || !proposal.evidence) continue;
    if (!(proposal.confidence >= MIN_PROPOSAL_CONFIDENCE)) continue;

    const proposed = normalizeName(proposal.name);
    if (!isValidName(proposed)) continue;
    const evidence = stripSpeakerPrefix(proposal.evidence);
    if (evidence.length < MIN_EVIDENCE_LENGTH) continue;

    const lineIndex = lines.findIndex((line) => line.text.includes(evidence));
    if (lineIndex < 0) continue;
    const line = lines[lineIndex]!;

    const name = resolveCandidate(proposed, input.candidates) ?? proposed;
    const nameKey = name.toLocaleLowerCase();
    const spokenFirstName = [firstToken(nameKey), firstToken(proposed.toLocaleLowerCase())].find(
      (token) => containsWord(line.text, token),
    );
    if (!spokenFirstName) continue;

    const addressedAtStart = new RegExp(
      `^${escapeRegExp(spokenFirstName)}[^\\p{L}\\p{N}]*[,?!]`,
      'u',
    );
    const nextVoice = lines
      .slice(lineIndex + 1, lineIndex + 1 + NEXT_VOICE_WINDOW_LINES)
      .find((next) => next.label !== line.label)?.label;
    const supported =
      line.label === proposal.label
        ? !addressedAtStart.test(line.text)
        : nextVoice === proposal.label;
    if (!supported) continue;

    if (excluded.has(nameKey) || usedNames.has(nameKey)) continue;
    accepted.set(proposal.label, name);
    usedNames.add(nameKey);
  }

  return accepted;
}

export function applySpeakerNames(
  chunks: StoredTranscriptChunk[],
  names: Map<string, string>,
): StoredTranscriptChunk[] {
  if (names.size === 0) return chunks;
  return chunks.map((chunk) => {
    if (chunk.speakerDisplayName?.trim()) return chunk;
    const name = names.get(chunk.speaker);
    return name ? { ...chunk, speakerDisplayName: name } : chunk;
  });
}
