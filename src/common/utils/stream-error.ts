import { inspect } from 'node:util';

const OPENAI_REQUEST_ID_PATTERN = /req_[a-zA-Z0-9]+/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractMessage(record: Record<string, unknown>): string | undefined {
  if (typeof record.message === 'string' && record.message.trim().length > 0) {
    return record.message.trim();
  }

  if (typeof record.error === 'string' && record.error.trim().length > 0) {
    return record.error.trim();
  }

  return undefined;
}

function extractCode(record: Record<string, unknown>): string | undefined {
  if (typeof record.code === 'string' || typeof record.code === 'number') {
    return String(record.code);
  }

  return undefined;
}

function extractRequestId(value: unknown): string | undefined {
  const text =
    typeof value === 'string'
      ? value
      : (() => {
          try {
            return JSON.stringify(value);
          } catch {
            return '';
          }
        })();

  const match = text.match(OPENAI_REQUEST_ID_PATTERN);
  return match?.[0];
}

function formatWithCode(
  message: string,
  code: string | undefined,
  source: unknown,
): string {
  const requestId = extractRequestId(message) ?? extractRequestId(source);
  const base =
    code && code !== message && code !== 'server_error' ? `${code}: ${message}` : message;

  if (requestId && !base.includes(requestId)) {
    return `${base} (request ID: ${requestId})`;
  }

  return base;
}

/**
 * Normalizes provider/SSE error payloads (including nested OpenAI envelopes) for logs and clients.
 */
export function formatStreamErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }

  if (typeof error === 'string') {
    return error;
  }

  if (!isRecord(error)) {
    return 'Unknown stream error';
  }

  const nestedError = error.error;
  if (isRecord(nestedError)) {
    const nestedMessage = extractMessage(nestedError);
    if (nestedMessage) {
      return formatWithCode(nestedMessage, extractCode(nestedError), nestedError);
    }
  }

  const message = extractMessage(error);
  if (message) {
    return formatWithCode(message, extractCode(error), error);
  }

  try {
    const json = JSON.stringify(error);
    if (json && json !== '{}') {
      return json;
    }
  } catch {
    // Fall through for circular references.
  }

  return inspect(error, { depth: 3, breakLength: 160 });
}
