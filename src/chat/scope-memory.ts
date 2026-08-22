import type { ChatIntent } from './chat.types';
import type { ConversationScopeMemory } from './pending-disambiguation.types';

export const CONVERSATION_SCOPE_TTL_SECONDS = 7 * 24 * 60 * 60;

const MAX_TOPICS = 10;
const MAX_TOOL_CALLS = 8;

type ScopedIntentHints = {
  hasVercel: boolean;
  hasPosthog: boolean;
  hasCalendar: boolean;
  hasTask: boolean;
  hasSlack: boolean;
  hasInsights: boolean;
  hasMeeting: boolean;
};

const normalizeItems = (items: string[] | undefined, maxItems: number): string[] | undefined => {
  if (!items || items.length === 0) {
    return undefined;
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(trimmed);
    if (normalized.length >= maxItems) {
      break;
    }
  }

  return normalized.length > 0 ? normalized : undefined;
};

const compactSection = <T extends Record<string, unknown>>(section: T | undefined): T | undefined => {
  if (!section) {
    return undefined;
  }

  const entries = Object.entries(section).filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries) as T;
};

export function mergeConversationScope(
  current: ConversationScopeMemory,
  patch: Partial<ConversationScopeMemory>,
): ConversationScopeMemory {
  return {
    vercel: compactSection({ ...current.vercel, ...patch.vercel }),
    posthog: compactSection({ ...current.posthog, ...patch.posthog }),
    slack: compactSection({ ...current.slack, ...patch.slack }),
    linear: compactSection({ ...current.linear, ...patch.linear }),
    jira: compactSection({ ...current.jira, ...patch.jira }),
    task: compactSection({ ...current.task, ...patch.task }),
    meeting: compactSection({ ...current.meeting, ...patch.meeting }),
    calendar: compactSection({ ...current.calendar, ...patch.calendar }),
    topics: normalizeItems([...(current.topics ?? []), ...(patch.topics ?? [])], MAX_TOPICS),
    lastIntent: patch.lastIntent ?? current.lastIntent,
    lastToolCalls: normalizeItems(patch.lastToolCalls ?? current.lastToolCalls, MAX_TOOL_CALLS),
  };
}

export function extractScopeTopics(message: string, intent?: ChatIntent): string[] {
  const normalized = message.toLowerCase();
  const topics: string[] = [];
  const addTopic = (topic: string) => {
    if (!topics.includes(topic)) {
      topics.push(topic);
    }
  };

  if (intent && intent !== 'general') {
    addTopic(intent);
  }

  const keywordTopics: Array<[string, RegExp]> = [
    ['vercel', /\bvercel\b/],
    ['posthog', /\bposthog\b/],
    ['analytics', /\banalytics|funnel|conversion|retention|cohort|hogql\b/],
    ['deployment', /\bdeploy(?:ment)?s?\b/],
    ['runtime', /\bruntime\b/],
    ['build', /\bbuild\b/],
    ['billing', /\bbilling|cost|spend|usage\b/],
    ['slack', /\bslack\b|#[a-z0-9_-]+/],
    ['calendar', /\bcalendar|schedule|availability\b/],
    ['meeting', /\bmeeting|meetings|transcript|standup|recap\b/],
    ['task', /\btask|tasks|todo|issue|issues\b/],
    ['linear', /\blinear\b/],
    ['jira', /\bjira\b/],
    ['feedback', /\bfeedback|customers?|users?\b/],
    ['insights', /\binsights?|recommendations?\b/],
  ];

  for (const [topic, pattern] of keywordTopics) {
    if (pattern.test(normalized)) {
      addTopic(topic);
    }
  }

  const keyMatches = message.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [];
  if (keyMatches.length > 0) {
    addTopic('task');
  }
  for (const key of keyMatches) {
    addTopic(key);
  }

  return topics.slice(0, MAX_TOPICS);
}

export function getScopedIntentHints(
  message: string,
  scope: ConversationScopeMemory,
): ScopedIntentHints {
  const normalized = message.toLowerCase();
  const hasPronounReference =
    /\b(it|that|this|them|those|one|ones|latest one|first one|last one)\b/.test(normalized) ||
    /\bwhat about\b|\bhow about\b|\band\b|\balso\b/.test(normalized);
  const hasMutationVerb =
    /\b(create|add|update|assign|reassign|make|implement|mark|close|complete|done|finish|move|rename|edit|change|status|reschedule|cancel|reply|post|send)\b/.test(
      normalized,
    );

  const hasTaskScope = Boolean(scope.task?.taskId || scope.task?.taskKey || scope.task?.taskTitle);
  const hasSlackScope = Boolean(scope.slack?.channelId || scope.slack?.threadTs);
  const hasMeetingScope = Boolean(scope.meeting?.meetingId || scope.meeting?.meetingTitle);
  const hasCalendarScope = Boolean(scope.calendar?.eventId || scope.calendar?.eventTitle);
  const hasVercelScope = Boolean(
    scope.vercel?.projectId || scope.vercel?.teamId || scope.vercel?.deploymentId,
  );
  const hasPosthogScope = Boolean(scope.posthog?.projectId || scope.posthog?.projectName);

  return {
    hasTask:
      hasTaskScope &&
      (/(\btask\b|\bissue\b|\bowner\b|\bassign\b|\bdue\b)/.test(normalized) ||
        (hasMutationVerb && (hasPronounReference || scope.lastIntent === 'task'))),
    hasSlack:
      hasSlackScope &&
      (/(\bslack\b|\bchannel\b|\bthread\b|\bdm\b)/.test(normalized) ||
        (/(\breply\b|\bpost\b|\bsend\b|\brespond\b|\bshare\b)/.test(normalized) &&
          (hasPronounReference || scope.lastIntent === 'slack'))),
    hasMeeting:
      hasMeetingScope &&
      (/(\bmeeting\b|\bsummary\b|\bnotes\b|\brecap\b|\baction items?\b|\bdecision\b)/.test(
        normalized,
      ) ||
        (hasPronounReference && scope.lastIntent === 'meeting')),
    hasCalendar:
      hasCalendarScope &&
      (/(\bcalendar\b|\bevent\b|\bschedule\b|\bavailability\b)/.test(normalized) ||
        (/(\bmove\b|\breschedule\b|\bcancel\b|\bupdate\b)/.test(normalized) &&
          (hasPronounReference || scope.lastIntent === 'calendar'))),
    hasVercel:
      hasVercelScope &&
      (/(\bvercel\b|\bdeploy(?:ment)?s?\b|\blogs?\b|\bruntime\b|\bbuild\b|\bbilling\b|\bcost\b|\bspend\b|\bproject\b)/.test(
        normalized,
      ) ||
        (hasPronounReference && scope.lastIntent === 'vercel')),
    hasPosthog:
      (hasPosthogScope || scope.lastIntent === 'posthog') &&
      (/(\bposthog\b|\banalytics\b|\bfunnel\b|\bdashboard\b|\binsight\b|\bhogql\b|\bconversion\b|\berror\b|\bllm\b|\bcost\b)/.test(
        normalized,
      ) ||
        hasPronounReference),
    hasInsights:
      scope.lastIntent === 'insights' &&
      (/(\bfeedback\b|\bcustomer\b|\buser\b|\bfeature\b|\bpain point\b)/.test(normalized) ||
        hasPronounReference),
  };
}
