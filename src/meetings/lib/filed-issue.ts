import type { DetectedActionResultJson } from '../../database/schema/meeting-detected-actions';

/** Linear issue URLs end in `/issue/<KEY>/<slug>`. */
const LINEAR_ISSUE_URL = /https:\/\/linear\.app\/[^\s"')]*\/issue\/([A-Z][A-Z0-9]*-\d+)[^\s"')]*/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The issue object in a create result: `{ issue: {...} }`, `{ data: {...} }`, or the result itself. */
function issueRecord(value: unknown): Record<string, unknown> | null {
  const record = asRecord(value);
  if (!record) return null;
  const nested = asRecord(record.issue) ?? asRecord(record.data);
  return nested && (nested.identifier || nested.url) ? nested : record;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * What a connector's create-issue result says was filed: the issue key and
 * link for the meeting trail. MCP results carry the issue as
 * `structuredContent`, as JSON text in `content`, or only as prose with a link.
 */
export function filedIssueFromConnectorResult(result: unknown): DetectedActionResultJson {
  const record = asRecord(result);
  const content = record?.content;
  const texts = Array.isArray(content)
    ? content
        .map((part) => text(asRecord(part)?.text))
        .filter((part): part is string => part !== null)
    : [];
  const candidates = [record?.structuredContent, ...texts.map(parseJson), record];

  for (const candidate of candidates) {
    const issue = issueRecord(candidate);
    const key = text(issue?.identifier);
    const url = text(issue?.url);
    if (key || url) {
      return {
        externalTaskId: text(issue?.id),
        externalTaskKey: key ?? (url ? (LINEAR_ISSUE_URL.exec(url)?.[1] ?? null) : null),
        externalTaskUrl: url,
      };
    }
  }

  for (const part of texts) {
    const match = LINEAR_ISSUE_URL.exec(part);
    if (match)
      return { externalTaskId: null, externalTaskKey: match[1], externalTaskUrl: match[0] };
  }
  return { externalTaskId: null, externalTaskKey: null, externalTaskUrl: null };
}
