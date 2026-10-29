export interface ToolCompletionRecord {
  name: string;
  result: unknown;
}

const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_KEYS = 30;
const MAX_STRING_LENGTH = 1_000;
const MAX_CONTEXT_LENGTH = 24_000;

function compactValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
  }
  if (depth >= 5) {
    return '[nested value omitted]';
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => compactValue(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      items.push(`[${value.length - MAX_ARRAY_ITEMS} more items omitted]`);
    }
    return items;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const compacted = Object.fromEntries(
      entries
        .slice(0, MAX_OBJECT_KEYS)
        .map(([key, nested]) => [key, compactValue(nested, depth + 1)]),
    );
    if (entries.length > MAX_OBJECT_KEYS) {
      compacted._omittedKeys = entries.length - MAX_OBJECT_KEYS;
    }
    return compacted;
  }
  return String(value);
}

/**
 * A run that stopped right after a click waiting for the user's OK needs no
 * model call to say so: the question is fixed ("Press "Send" on
 * web.telegram.org?"). Null when the last result isn't one.
 */
export function confirmationQuestion(records: ToolCompletionRecord[]): string | null {
  const last = records.at(-1)?.result;
  if (!last || typeof last !== 'object') return null;
  const result = last as Record<string, unknown>;
  if (result.type !== 'chrome_click' || result.requiresConfirmation !== true) return null;
  const page = (result.untrustedPageContent ?? {}) as Record<string, unknown>;
  const label =
    typeof page.label === 'string' ? page.label.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  const site = typeof result.site === 'string' ? result.site : '';
  if (!label) return null;
  return site ? `Press "${label}" on ${site}?` : `Press "${label}"?`;
}

export function serializeToolCompletionContext(records: ToolCompletionRecord[]): string {
  const included: ToolCompletionRecord[] = [];

  for (const record of records) {
    const candidate = [...included, { name: record.name, result: compactValue(record.result) }];
    const serialized = JSON.stringify(candidate);
    if (serialized.length > MAX_CONTEXT_LENGTH) {
      break;
    }
    included.push(candidate.at(-1)!);
  }

  return JSON.stringify({
    toolResults: included,
    omittedToolResults: Math.max(0, records.length - included.length),
  });
}

function taskIdentity(task: Record<string, unknown>): string {
  for (const key of ['externalKey', 'id', 'title']) {
    const value = task[key];
    if (typeof value === 'string' && value.trim()) {
      return `${key}:${value.trim().toLowerCase()}`;
    }
  }
  return JSON.stringify(task);
}

export function buildDeterministicToolCompletion(records: ToolCompletionRecord[]): string {
  const messages: string[] = [];
  const tasks = new Map<string, Record<string, unknown>>();
  const errors: string[] = [];

  for (const record of records) {
    if (!record.result || typeof record.result !== 'object') continue;
    const result = record.result as Record<string, unknown>;
    if (typeof result.message === 'string' && result.message.trim()) {
      messages.push(result.message.trim());
    }
    if (typeof result.error === 'string' && result.error.trim()) {
      errors.push(result.error.trim());
    }
    if (Array.isArray(result.tasks)) {
      for (const task of result.tasks) {
        if (!task || typeof task !== 'object') continue;
        const taskRecord = task as Record<string, unknown>;
        tasks.set(taskIdentity(taskRecord), taskRecord);
      }
    }
  }

  if (messages.length > 0) {
    return messages.at(-1)!;
  }

  if (tasks.size > 0) {
    const taskList = [...tasks.values()];
    const lines = taskList.slice(0, 8).map((task) => {
      const key = typeof task.externalKey === 'string' ? `${task.externalKey}: ` : '';
      const title = typeof task.title === 'string' ? task.title : 'Untitled task';
      const attributes = [task.priority, task.status, task.assigneeName]
        .filter((value): value is string => typeof value === 'string' && Boolean(value))
        .join(', ');
      return `- ${key}${title}${attributes ? ` (${attributes})` : ''}`;
    });
    return `I found ${taskList.length} relevant task${taskList.length === 1 ? '' : 's'}:\n${lines.join('\n')}`;
  }

  if (errors.length > 0) {
    return `I couldn't complete the requested lookup because ${errors.at(-1)}. Please retry once the connected service is available.`;
  }

  const completedTools = [...new Set(records.map((record) => record.name))];
  return completedTools.length > 0
    ? `I completed the ${completedTools.join(', ')} lookup${completedTools.length === 1 ? '' : 's'}, but the returned data could not be summarized safely. Please retry the request.`
    : 'I could not complete the requested lookup. Please retry the request.';
}
