import type { EventMessage } from 'posthog-node';

/**
 * PostHog never receives meeting, message or prompt content. It keeps token
 * counts, latency, model, cost, trace IDs and the shape of a payload (sizes,
 * counts, tool names), never the text.
 */

/** @posthog/ai event properties that carry prompts, outputs or provider payloads. */
const LLM_CONTENT_PROPERTIES = [
  '$ai_input',
  '$ai_output_choices',
  '$ai_input_state',
  '$ai_output_state',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @posthog/ai serializes the whole error, and the AI SDK's APICallError
 * carries the request body (the prompt) and the response body. Only the error
 * name and status code are kept.
 */
function summarizeLlmError(error: unknown): string {
  let parsed: unknown = error;
  if (typeof error === 'string') {
    try {
      parsed = JSON.parse(error);
    } catch {
      parsed = undefined;
    }
  }
  const summary: Record<string, unknown> = { name: 'Error' };
  if (isRecord(parsed)) {
    if (typeof parsed.name === 'string') summary.name = parsed.name;
    if (typeof parsed.statusCode === 'number') summary.statusCode = parsed.statusCode;
  }
  return JSON.stringify(summary);
}

/**
 * before_send for the LLM analytics client. Privacy mode already blanks
 * $ai_input and $ai_output_choices; this also removes what privacy mode lets
 * through: provider metadata (OpenRouter puts reasoning text and file
 * annotations there) and serialized errors (which carry the request body).
 */
export function scrubLlmAnalyticsEvent(event: EventMessage | null): EventMessage | null {
  if (!event?.properties) return event;
  const properties: Record<string, unknown> = { ...event.properties };
  for (const key of LLM_CONTENT_PROPERTIES) {
    if (key in properties) properties[key] = null;
  }
  delete properties.$ai_provider_metadata;
  if (isRecord(properties.$ai_usage)) {
    const usage = properties.$ai_usage.usage;
    properties.$ai_usage = usage === undefined ? {} : { usage };
  }
  if (properties.$ai_error !== undefined) {
    properties.$ai_error = summarizeLlmError(properties.$ai_error);
  }
  return { ...event, properties };
}

/**
 * A label is a short, space-free identifier: an ID, enum value, model or tool
 * name, or a route reason like `rule:single_candidate:meeting_qa`. Free text
 * (sentences, titles, names) never matches.
 */
const LABEL_PATTERN = /^[A-Za-z0-9_.:+|/@-]{1,200}$/;

function isLabel(value: unknown): value is string {
  return typeof value === 'string' && LABEL_PATTERN.test(value);
}

/**
 * Fields whose label values PostHog keeps (dashboards group by them). Any
 * other string, and any value here that is not a label, is sent as its length.
 */
const TRACE_LABEL_KEYS = new Set([
  'model',
  'role',
  'toolName',
  'unavailableToolName',
  'organizationId',
  'meetingId',
  'scheduleId',
  'eventId',
  'conversationId',
  'intent',
  'primaryIntent',
  'routeReason',
  'retryMode',
  'source',
  'feature',
  'flow',
  'surface',
  'aiSurface',
  'kind',
  'replayOfRunId',
  'requestedIntentOverride',
  'requestedModelOverride',
]);

/** List fields kept when every item is a label (intents, tool names). */
const TRACE_LABEL_LIST_KEYS = new Set([
  'candidateIntents',
  'eligibleToolNames',
  'selectedToolNames',
]);

function toolNames(items: unknown[]): string[] {
  return items
    .map((item) => (isRecord(item) && isLabel(item.toolName) ? item.toolName : null))
    .filter((name): name is string => name !== null);
}

/**
 * Content-free summary of a trace payload or trace metadata (a user message,
 * chat history, a response, tool arguments or results, routing details).
 * Top-level numbers and booleans (counts, durations, flags) and label fields
 * stay; other strings become their length, arrays their count (plus tool
 * names), and nested objects are dropped.
 */
export function summarizeTracePayload(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return { length: value.length };
  if (typeof value === 'number' || typeof value === 'boolean') return { value };
  if (Array.isArray(value)) {
    const names = toolNames(value);
    return { count: value.length, ...(names.length ? { toolNames: names } : {}) };
  }
  if (!isRecord(value)) return undefined;

  const summary: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' || typeof entry === 'boolean') {
      summary[key] = entry;
    } else if (typeof entry === 'string') {
      if (TRACE_LABEL_KEYS.has(key) && isLabel(entry)) summary[key] = entry;
      else summary[`${key}Length`] = entry.length;
    } else if (Array.isArray(entry)) {
      if (TRACE_LABEL_LIST_KEYS.has(key) && entry.every(isLabel)) {
        summary[key] = entry;
        continue;
      }
      summary[`${key}Count`] = entry.length;
      const names = toolNames(entry);
      if (names.length) summary[`${key}ToolNames`] = names;
    }
  }
  return summary;
}

const ERROR_NAME_PATTERN = /^\s*([A-Za-z_$][\w$]*(?:Error|Exception))\b/;

/**
 * An error as `name[:code][:status]`, e.g. `AI_APICallError:400`. Never the
 * message: AI SDK validation and parse errors embed model output, and tool
 * errors can echo their arguments.
 */
export function summarizeError(error: unknown): string {
  const record =
    isRecord(error) || error instanceof Error ? (error as Record<string, unknown>) : {};
  const name = isLabel(record.name) ? record.name : 'Error';
  const parts = [name];
  if (isLabel(record.code) || typeof record.code === 'number') parts.push(String(record.code));
  if (typeof record.statusCode === 'number') parts.push(String(record.statusCode));
  return parts.join(':');
}

/**
 * A status message as PostHog sees it: short codes (`rate_limited`,
 * `memory_quota`, `AI_APICallError:400`) stay; anything else is reduced to
 * the error name it starts with, or `error`.
 */
export function summarizeStatusMessage(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  if (isLabel(message) && message.length <= 64) return message;
  return ERROR_NAME_PATTERN.exec(message)?.[1] ?? 'error';
}
