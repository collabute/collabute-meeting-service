import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';

export interface SpeakerNameProposal {
  label: string;
  name: string | null;
  evidence: string | null;
  confidence: number;
}

const MIN_PROPOSAL_CONFIDENCE = 0.7;
const MAX_NAME_LENGTH = 80;

function normalizeName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

function normalizeForSearch(value: string): string {
  return normalizeName(value)
    .toLocaleLowerCase()
    .replace(/[\u2018\u2019]/gu, "'");
}

function containsWord(haystack: string, word: string): boolean {
  if (!word) return false;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(haystack);
}

export function uniqueNames(names: Array<string | null | undefined>): string[] {
  const byKey = new Map<string, string>();
  for (const value of names) {
    if (!value) continue;
    const name = normalizeName(value);
    if (!name || name.length > MAX_NAME_LENGTH || name.includes('@')) continue;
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

export function buildNamingTranscript(
  chunks: StoredTranscriptChunk[],
  ownerName: string | null,
  maxChars: number,
): string {
  const lines = chunks.map((chunk) => {
    const knownName =
      chunk.speakerDisplayName?.trim() || (chunk.speaker === 'me' ? ownerName : null);
    const speaker = knownName ? `${chunk.speaker} (${knownName})` : chunk.speaker;
    return `${speaker}: ${chunk.text.trim()}`;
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

export function acceptSpeakerNames(
  proposals: SpeakerNameProposal[],
  input: { labels: string[]; candidates: string[]; transcript: string },
): Map<string, string> {
  const labels = new Set(input.labels);
  const transcript = normalizeForSearch(input.transcript);
  const accepted = new Map<string, string>();

  for (const proposal of proposals) {
    if (!labels.has(proposal.label) || accepted.has(proposal.label)) continue;
    if (!proposal.name || !proposal.evidence) continue;
    if (!(proposal.confidence >= MIN_PROPOSAL_CONFIDENCE)) continue;

    const name = normalizeName(proposal.name);
    if (!name || name.length > MAX_NAME_LENGTH || name.includes('@')) continue;
    const evidence = normalizeForSearch(proposal.evidence);
    if (evidence.length < 3 || !transcript.includes(evidence)) continue;

    const nameKey = name.toLocaleLowerCase();
    const firstName = nameKey.split(' ')[0] ?? '';
    const candidate =
      input.candidates.find((value) => value.toLocaleLowerCase() === nameKey) ??
      input.candidates.find((value) => value.toLocaleLowerCase().split(' ')[0] === firstName);
    if (candidate) {
      accepted.set(proposal.label, candidate);
      continue;
    }
    if (containsWord(evidence, firstName)) {
      accepted.set(proposal.label, name);
    }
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
