import type { MeetingPrepSubject } from '../database/schema/meeting-prep-reports';

export interface PrepAttendee {
  email: string;
  name: string | null;
  isInternalUser: boolean;
}

export interface OutsideCompanyGroup {
  domain: string;
  name: string;
  attendees: Array<{ email: string; name: string | null }>;
}

const AUDIENCE_LABEL = /^(Internal teammate|External contact)\s+[—-]\s+/i;

const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
]);

const PUBLIC_MAIL_LABELS = new Set([
  'gmail',
  'googlemail',
  'outlook',
  'hotmail',
  'live',
  'yahoo',
  'icloud',
  'aol',
  'protonmail',
]);

export function emailDomain(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) return null;
  return normalizeDomain(normalized.slice(at + 1));
}

export function normalizeDomain(value: string | null | undefined): string | null {
  if (!value) return null;
  const domain = value
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return null;
  return domain;
}

/** Consumer mailbox hosts, including country-code forms such as yahoo.co.uk. */
export function isPublicMailDomain(domain: string): boolean {
  const normalized = normalizeDomain(domain);
  if (!normalized) return false;
  if (PUBLIC_MAIL_DOMAINS.has(normalized)) return true;
  const [label, ...rest] = normalized.split('.');
  if (!label || rest.length === 0 || !PUBLIC_MAIL_LABELS.has(label)) return false;
  return rest.every((part) => /^[a-z]{2,3}$/.test(part));
}

export function companyNameFromDomain(domain: string): string {
  const label = domain.split('.')[0] ?? domain;
  if (!label) return domain;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

const IMAGE_URL =
  /https?:\/\/(?:www\.)?google\.com\/s2\/favicons\?[^\s)]+|https?:\/\/[^\s)]+\.(?:png|jpe?g|gif|webp|svg|ico|avif)(?:\?[^\s)]*)?/gi;

/** Drops image URLs the model may copy. Ordinary links stay. */
export function stripImageUrls(text: string): string {
  return text
    .replace(/!\[[^\]]*]\([^)]*\)/g, '')
    .replace(IMAGE_URL, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Drops a logo URL if one is still on a company fact. The model must not see it. */
export function prepFactsForModel<TFacts extends { companies: object[] }>(
  facts: TFacts,
): TFacts {
  return {
    ...facts,
    companies: facts.companies.map((company) => {
      if (!('logoUrl' in company)) return company;
      const { logoUrl: _logoUrl, ...rest } = company as { logoUrl?: string };
      return rest;
    }),
  } as TFacts;
}

export function mentionsCompany(text: string, company: { domain: string; name: string }): boolean {
  return containsTerm(text, company.domain) || containsTerm(text, company.name);
}

export function companyMemoryLines(
  input: {
    memories: Array<{ content?: string | null }>;
    structuredContext?: Record<string, unknown> | null;
  },
  company: { domain: string; name: string },
): string[] {
  const structured = input.structuredContext ?? {};
  const texts = [
    ...input.memories.map((memory) => memory.content ?? ''),
    ...recordTexts(structured.recentDecisions, ['title', 'description']),
    ...recordTexts(structured.relatedMeetings, ['title', 'summary', 'decisions']),
    ...recordTexts(structured.relatedTasks, ['title']),
  ];

  const lines: string[] = [];
  for (const text of texts) {
    const trimmed = text.trim();
    if (!trimmed || !mentionsCompany(trimmed, company)) continue;
    if (lines.some((line) => line === trimmed)) continue;
    lines.push(trimmed);
    if (lines.length === 3) break;
  }
  return lines;
}

function recordTexts(value: unknown, keys: string[]): string[] {
  if (!Array.isArray(value)) return [];
  const lines: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of keys) {
      const field = record[key];
      if (typeof field === 'string' && field.trim()) parts.push(field.trim());
      if (!Array.isArray(field)) continue;
      for (const entry of field) {
        if (typeof entry === 'string' && entry.trim()) parts.push(entry.trim());
      }
    }
    if (parts.length > 0) lines.push(parts.join('. '));
  }
  return lines;
}

function containsTerm(text: string, term: string): boolean {
  const normalized = term.trim().toLowerCase();
  if (normalized.length < 3) return false;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'i').test(text);
}

/** Drops the audience sentence the relationship graph prefixes onto knownContext. */
export function stripAudienceLabel(knownContext: string | null): string | null {
  if (!knownContext) return null;
  const stripped = knownContext.replace(AUDIENCE_LABEL, '').trim();
  return stripped.length > 0 ? stripped : null;
}

export function groupOutsideCompanies(
  attendees: PrepAttendee[],
  primaryDomain: string | null,
  options?: { relationshipLoaded?: boolean },
): OutsideCompanyGroup[] {
  if (options?.relationshipLoaded === false) return [];

  const ours = normalizeDomain(primaryDomain);
  const groups = new Map<string, OutsideCompanyGroup>();

  for (const attendee of attendees) {
    if (attendee.isInternalUser) continue;
    const domain = emailDomain(attendee.email);
    if (!domain || domain === ours || isPublicMailDomain(domain)) continue;

    const existing = groups.get(domain);
    const person = { email: attendee.email, name: attendee.name };
    if (existing) {
      existing.attendees.push(person);
      continue;
    }

    groups.set(domain, {
      domain,
      name: companyNameFromDomain(domain),
      attendees: [person],
    });
  }

  return [...groups.values()];
}

export function groundPrepSubjects(
  subjects: MeetingPrepSubject[],
  facts: {
    people: Array<{ name: string; email: string }>;
    companies: Array<{ domain: string; name: string }>;
  },
): MeetingPrepSubject[] {
  const people = new Set(
    facts.people
      .flatMap((person) => [person.name, person.email])
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0),
  );
  const companies = new Map(
    facts.companies.flatMap((company) => {
      const domain = normalizeDomain(company.domain);
      if (!domain || isPublicMailDomain(domain)) return [];
      return [[domain, company.name] as const];
    }),
  );
  const grounded: MeetingPrepSubject[] = [];

  for (const subject of subjects) {
    const label = subject.label.trim();
    if (!label) continue;

    if (subject.kind === 'company') {
      const domain = normalizeDomain(subject.domain);
      if (!domain || !companies.has(domain)) continue;
      if (grounded.some((item) => item.kind === 'company' && item.domain === domain)) continue;
      grounded.push({ kind: 'company', label: companies.get(domain) ?? label, domain });
      continue;
    }

    if (!people.has(label.toLowerCase())) continue;
    if (
      grounded.some(
        (item) => item.kind === 'person' && item.label.toLowerCase() === label.toLowerCase(),
      )
    ) {
      continue;
    }
    grounded.push({ kind: 'person', label, domain: null });
  }

  for (const [domain, name] of companies) {
    if (grounded.some((item) => item.kind === 'company' && item.domain === domain)) continue;
    grounded.push({ kind: 'company', label: name, domain });
  }

  return grounded;
}

export interface PrepSourceRef {
  meetingId: string;
  title: string;
}

const PREP_SOURCE_CAP = 8;

/** Meetings the note was built from. Empty when the facts have no meeting ids. */
export function collectPrepSources(facts: {
  you?: { recentMeetings?: Array<{ meetingId?: string; title?: string }> };
  people?: Array<{ sharedMeetings?: Array<{ meetingId?: string; title?: string }> }>;
  openProblems?: Array<{ sourceMeetingId?: string | null; sourceMeetingTitle?: string | null }>;
  companies?: Array<{ meetings?: Array<{ meetingId?: string; title?: string }> }>;
}): PrepSourceRef[] {
  const sources: PrepSourceRef[] = [];
  const seen = new Set<string>();
  const add = (meetingId: string | null | undefined, title: string | null | undefined) => {
    const id = meetingId?.trim();
    if (!id || seen.has(id) || sources.length >= PREP_SOURCE_CAP) return;
    seen.add(id);
    sources.push({ meetingId: id, title: title?.trim() || 'Meeting' });
  };

  for (const meeting of facts.you?.recentMeetings ?? []) add(meeting.meetingId, meeting.title);
  for (const person of facts.people ?? []) {
    for (const meeting of person.sharedMeetings ?? []) add(meeting.meetingId, meeting.title);
  }
  for (const problem of facts.openProblems ?? []) {
    add(problem.sourceMeetingId, problem.sourceMeetingTitle);
  }
  for (const company of facts.companies ?? []) {
    for (const meeting of company.meetings ?? []) add(meeting.meetingId, meeting.title);
  }
  return sources;
}
