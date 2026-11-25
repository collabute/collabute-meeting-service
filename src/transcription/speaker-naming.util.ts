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
const NEXT_VOICE_WINDOW_LINES = 3;
const DOMINANT_SPEECH_SHARE = 0.8;
const LINE_PATTERN = /^((?:me|room|unknown|them-\d+))(?: \(.*?\))?: (.*)$/u;
const CUT_MARKER = '[...]';
const NOT_LETTER = '[^\\p{L}\\p{N}]';
const CUE_GAP = '(?:(?:,?\\s+(?:uh|um|er))+,?\\s+|\\s+)';
const CLAUSE_END = '\\s*(?:[.,!?;:]|$)';
const NOT_POSSESSIVE = "(?!['\u2019]s?(?:\\P{L}|$))";
const SELF_INTRO_CUES = ["i'm", 'i am', 'my name is', "my name's", 'call me'];
const CLAUSE_START_SELF_CUES = ['this is'];
const SELF_INTRO_TRAILERS = ['here', 'speaking'];
const INTRO_CUES = [
  "here's",
  'here is',
  'conversation with',
  'talking with',
  'joined by',
  'joining us is',
  'joining us today is',
  'my guest is',
  'my guest today is',
  'with me is',
  'with me today is',
];
const GREETING_CUES = ['welcome', 'welcome back', 'hi', 'hey', 'hello', 'over to you', 'go ahead'];
const BARE_THANKS =
  /(?:^|[.,!?;:]\s*)(?:(?:ok|okay|great|cool),?\s+)?(?:thanks|thank you)(?:\s+(?:so|very)\s+much)?$/u;

interface NamingLine {
  label: string;
  text: string;
  cut?: boolean;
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

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/iu;
const ZOOM_HOST = /(?:^|\.)(?:zoom\.us|zoomgov\.com)$/u;
const ZOOM_MEETING_PATH = /^\/(?:j|s|w|wc(?:\/join)?)\/(\d+)(?:\/|$)/u;
const TEAMS_HOST = /(?:^|\.)teams\.(?:microsoft\.com|microsoft\.us|live\.com)$/u;
const TEAMS_MEETUP_JOIN = /\/l\/meetup-join\/([^/?#]+)/u;
const TEAMS_MEET_PATH = /^\/meet\/([^/?#]+)/u;

/** Decodes up to three times, for links that were encoded more than once. */
function safeDecode(value: string): string {
  let decoded = value;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return decoded;
}

/**
 * Comparable form of a meeting link, so the same call matches across the
 * calendar and the recording:
 * - Google Meet by meeting code, in any path segment (`/_meet/<code>`),
 * - Zoom (and ZoomGov) by numeric meeting ID, across regional, vanity and
 *   web-client links,
 * - Teams by the meetup-join thread, also when it sits in the fragment of a
 *   web-client link, or by the `/meet/<id>` ID. Other Teams links return null.
 * Anything else compares by host (lowercased, without `www.`), path without a
 * trailing slash, and the full query string, since links like Webex
 * `j.php?MTID=…` carry the meeting in the query.
 */
export function meetingUrlKey(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase().replace(/^www\./u, '');
    if (!host) return null;

    const meetCode =
      host === 'meet.google.com'
        ? url.pathname.split('/').find((segment) => MEET_CODE.test(segment))
        : null;
    if (meetCode) return `meet:${meetCode.toLowerCase()}`;

    if (ZOOM_HOST.test(host)) {
      const confno =
        url.pathname.replace(/\/+$/u, '') === '/join' ? url.searchParams.get('confno') : null;
      const zoomId =
        ZOOM_MEETING_PATH.exec(url.pathname)?.[1] ??
        (confno && /^\d+$/u.test(confno) ? confno : null);
      if (zoomId) return `zoom:${zoomId}`;
    }

    if (TEAMS_HOST.test(host)) {
      const thread =
        TEAMS_MEETUP_JOIN.exec(url.pathname)?.[1] ?? TEAMS_MEETUP_JOIN.exec(url.hash)?.[1];
      if (thread) return `teams:${safeDecode(thread).toLowerCase()}`;
      const meetId = TEAMS_MEET_PATH.exec(url.pathname)?.[1];
      return meetId ? `teams:meet:${meetId}` : null;
    }

    return `${host}${url.pathname.replace(/\/+$/u, '')}${url.search}`;
  } catch {
    return null;
  }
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

export function allRemoteLabels(chunks: StoredTranscriptChunk[]): string[] {
  return [
    ...new Set(chunks.map((chunk) => chunk.speaker).filter((label) => label.startsWith('them-'))),
  ].sort();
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
      chunk.speakerDisplayName?.replace(/\s+/gu, ' ').trim() ||
      (chunk.speaker === 'me' ? ownerName : null);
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
    if (raw.trim() === CUT_MARKER) {
      lines.push({ label: '', text: '', cut: true });
      continue;
    }
    const match = LINE_PATTERN.exec(raw);
    if (match) lines.push({ label: match[1]!, text: normalizeForSearch(match[2]!) });
  }
  return lines;
}

function alternatives(cues: string[]): string {
  return cues.map(escapeRegExp).join('|');
}

function nameAfter(cues: string[], name: string, prefix = `(?:^|${NOT_LETTER})`): RegExp {
  return new RegExp(
    `${prefix}(?:${alternatives(cues)})${CUE_GAP}${escapeRegExp(name)}(?=$|${NOT_LETTER})${NOT_POSSESSIVE}`,
    'u',
  );
}

function introducesSelf(text: string, names: string[]): boolean {
  return names.some(
    (name) =>
      nameAfter(SELF_INTRO_CUES, name).test(text) ||
      new RegExp(
        `(?:^|[.,!?;:]\\s*|(?:hi|hey|hello)(?:\\s+\\p{L}+)?,?\\s+)(?:${alternatives(CLAUSE_START_SELF_CUES)})${CUE_GAP}${escapeRegExp(name)}(?=${CLAUSE_END}|\\s+from${NOT_LETTER})`,
        'u',
      ).test(text) ||
      new RegExp(
        `(?:^|[.,!?;:]\\s*)${escapeRegExp(name)}(?:\\s+from\\s+[\\p{L}\\p{N}.&-]+(?:\\s+[\\p{L}\\p{N}.&-]+)?)?\\s+(?:${alternatives(SELF_INTRO_TRAILERS)})(?=${CLAUSE_END})`,
        'u',
      ).test(text),
  );
}

const GROUP_WORDS = new Set([
  'everyone',
  'everybody',
  'all',
  'guys',
  'folks',
  'there',
  'team',
  'again',
  'back',
]);

function greetsSomeoneElse(text: string, names: string[]): boolean {
  const own = new Set(names.map((name) => firstToken(name)));
  const greeted = new RegExp(
    `(?:^|${NOT_LETTER})(?:hi|hey|hello|welcome)\\s*,?\\s+(\\p{L}+)(?=\\s*(?:[,.!?]|$)|\\s+and\\s)`,
    'gu',
  );
  for (const match of text.matchAll(greeted)) {
    const target = match[1]!;
    if (!own.has(target) && !GROUP_WORDS.has(target)) return true;
  }
  return false;
}

function addressCue(text: string, names: string[]): 'intro' | 'greeting' | null {
  if (greetsSomeoneElse(text, names)) return null;
  for (const name of names) {
    const word = escapeRegExp(name);
    if (nameAfter(INTRO_CUES, name).test(text)) return 'intro';
    if (nameAfter(GREETING_CUES, name).test(text)) return 'greeting';
    if (
      new RegExp(
        `(?:^|${NOT_LETTER})(?:${alternatives(GREETING_CUES)}),\\s+${word}(?=\\s*(?:[,.!?]|$))`,
        'u',
      ).test(text)
    ) {
      return 'greeting';
    }
    if (new RegExp(`^${word}\\s*,\\s+\\p{L}`, 'u').test(text)) return 'greeting';
    const vocativeEnd = new RegExp(`,\\s*${word}\\s*[.?!]?$`, 'u').exec(text);
    if (vocativeEnd && !BARE_THANKS.test(text.slice(0, vocativeEnd.index).trim())) {
      return 'greeting';
    }
  }
  return null;
}

function stripSpeakerPrefix(evidence: string): string {
  const match = LINE_PATTERN.exec(normalizeName(evidence));
  return normalizeForSearch(match ? match[2]! : evidence);
}

function resolveCandidate(name: string, candidates: string[]): string | null {
  const nameKey = name.toLocaleLowerCase();
  const exact = candidates.find((candidate) => candidate.toLocaleLowerCase() === nameKey);
  if (exact) return exact;
  if (nameKey.includes(' ')) return null;
  const sameFirstName = candidates.filter(
    (candidate) => firstToken(candidate.toLocaleLowerCase()) === nameKey,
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
    usedNames?: string[];
  },
): Map<string, string> {
  const labels = new Set(input.labels);
  const lines = parseNamingLines(input.transcript);
  const excluded = new Set(
    (input.excludedNames ?? []).map((name) => normalizeName(name).toLocaleLowerCase()),
  );
  const excludedFirstNames = new Set([...excluded].map(firstToken));
  const accepted = new Map<string, string>();
  const usedNames = new Set(
    (input.usedNames ?? []).map((name) => normalizeName(name).toLocaleLowerCase()),
  );

  const ordered = [...proposals].sort((left, right) => right.confidence - left.confidence);
  for (const proposal of ordered) {
    if (!labels.has(proposal.label) || accepted.has(proposal.label)) continue;
    if (!proposal.name || !proposal.evidence) continue;
    if (!(proposal.confidence >= MIN_PROPOSAL_CONFIDENCE)) continue;

    const proposed = normalizeName(proposal.name);
    if (!isValidName(proposed)) continue;
    const evidence = stripSpeakerPrefix(proposal.evidence);
    if (evidence.length < MIN_EVIDENCE_LENGTH) continue;

    const candidate = resolveCandidate(proposed, input.candidates);
    const name = candidate ?? proposed;
    const nameKey = name.toLocaleLowerCase();
    const spokenForms = uniqueNames([
      proposed.toLocaleLowerCase(),
      nameKey,
      firstToken(proposed.toLocaleLowerCase()),
    ]).map((form) => form.toLocaleLowerCase());

    const otherNames = [
      ...input.candidates,
      ...proposals.map((other) => other.name ?? '').filter(Boolean),
    ]
      .map((other) => firstToken(normalizeName(other).toLocaleLowerCase()))
      .filter((token) => token && token !== firstToken(nameKey));

    const supported = lines.some((line, lineIndex) => {
      if (line.cut || !line.text.includes(evidence)) return false;
      const spoken = spokenForms.filter((form) => containsWord(line.text, form));
      if (spoken.length === 0) return false;
      if (!candidate && !containsWord(line.text, proposed.toLocaleLowerCase())) return false;
      if (line.label === proposal.label) return introducesSelf(line.text, spoken);
      if (otherNames.some((other) => containsWord(line.text, other))) return false;
      let nextVoice: string | undefined;
      for (const next of lines.slice(lineIndex + 1, lineIndex + 1 + NEXT_VOICE_WINDOW_LINES)) {
        if (next.cut) break;
        if (next.label !== line.label) {
          nextVoice = next.label;
          break;
        }
      }
      if (nextVoice !== proposal.label) return false;
      const cue = addressCue(line.text, spoken);
      if (cue === 'intro') {
        return !lines.slice(0, lineIndex).some((earlier) => earlier.label === proposal.label);
      }
      return cue === 'greeting';
    });
    if (!supported) continue;

    if (excluded.has(nameKey) || usedNames.has(nameKey)) continue;
    if (!candidate && excludedFirstNames.has(firstToken(nameKey))) continue;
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
