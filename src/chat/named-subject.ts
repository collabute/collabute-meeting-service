const NAMED_EVENT_PATTERN =
  /\b(?:prep(?:are)? me for|brief me for|get me ready for)\b/i;

const QUOTED_SUBJECT_PATTERN =
  /(?:prep(?:are)? me for|brief me for|get me ready for)\s+["']([^"']+)["']/i;

const REST_SUBJECT_PATTERN =
  /(?:prep(?:are)? me for|brief me for|get me ready for)\s+(.+?)(?:\.|$)/i;

const SUBJECT_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'me',
  'my',
  'this',
  'that',
  'with',
  'from',
  'meeting',
  'meetings',
  'call',
  'sync',
  'prep',
  'today',
  'tomorrow',
  'yesterday',
  'upcoming',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

export function extractNamedEventSubject(message: string): string | null {
  const trimmed = message.trim();
  if (!NAMED_EVENT_PATTERN.test(trimmed)) return null;

  const quoted = trimmed.match(QUOTED_SUBJECT_PATTERN);
  if (quoted?.[1]?.trim()) return quoted[1].trim();

  const titleLine = trimmed.match(/Meeting title:\s*(.+)/i);
  if (titleLine?.[1]?.trim()) return titleLine[1].trim();

  const rest = trimmed.match(REST_SUBJECT_PATTERN);
  const subject = rest?.[1]?.replace(/\([^)]*\)\s*$/, '').trim();
  return subject || null;
}

function nameTokens(userName: string | undefined): Set<string> {
  const tokens = new Set<string>();
  if (!userName) return tokens;

  for (const part of userName.toLowerCase().split(/[^a-z0-9]+/)) {
    if (part.length >= 3) tokens.add(part);
  }

  return tokens;
}

function significantTokens(value: string, ignored: Set<string>): Set<string> {
  const tokens = new Set<string>();

  for (const part of value.toLowerCase().split(/[^a-z0-9]+/)) {
    if (part.length < 3) continue;
    if (SUBJECT_STOPWORDS.has(part) || ignored.has(part)) continue;
    tokens.add(part);
  }

  return tokens;
}

/**
 * null: the user did not name one event, so this meeting can be summarized.
 * true: the meeting title shares a subject token with the named event.
 * false: the meeting is a different subject.
 */
export function meetingMatchesNamedSubject(
  userMessage: string,
  meetingTitle: string,
  userName?: string,
): boolean | null {
  const subject = extractNamedEventSubject(userMessage);
  if (!subject) return null;

  const ignored = nameTokens(userName);
  const subjectTokens = significantTokens(subject, ignored);
  if (subjectTokens.size === 0) return null;

  const titleTokens = significantTokens(meetingTitle, ignored);
  for (const token of subjectTokens) {
    if (titleTokens.has(token)) return true;
  }

  return false;
}

export function omitUnrelatedMeetingBrief<T extends { type?: unknown; meeting?: unknown }>(
  result: T,
  userMessage: string | undefined,
  userName?: string,
): T & { matchedSubject?: false } {
  if (!userMessage || result.type !== 'meeting_summary') return result;

  const meeting = result.meeting;
  if (!meeting || typeof meeting !== 'object' || Array.isArray(meeting)) {
    return result;
  }

  const titleValue = (meeting as { title?: unknown }).title;
  const title = typeof titleValue === 'string' ? titleValue : '';
  if (meetingMatchesNamedSubject(userMessage, title, userName) !== false) {
    return result;
  }

  const meetingRecord = { ...(meeting as Record<string, unknown>) };
  delete meetingRecord.brief;
  delete meetingRecord.liveTranscript;
  delete meetingRecord.note;

  return {
    ...result,
    matchedSubject: false,
    meeting: meetingRecord,
  };
}
