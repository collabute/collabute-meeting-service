const OPENAI_REQUEST_ID_PATTERN = /req_[a-zA-Z0-9]+/;

const GENERIC_STREAM_ERROR = 'Unknown stream error';
const MAX_MESSAGE_LENGTH = 300;

// Secret-looking tokens that must never reach clients or chat history.
const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-]+/gi,
  /sk-[A-Za-z0-9._\-]+/g,
  /req_[A-Za-z0-9]+/g,
];

function redactSecrets(message: string): string {
  return SECRET_PATTERNS.reduce(
    (text, pattern) => text.replace(pattern, '[redacted]'),
    message,
  );
}

function sanitizeMessage(message: string): string {
  const redacted = redactSecrets(message);
  return redacted.length > MAX_MESSAGE_LENGTH
    ? `${redacted.slice(0, MAX_MESSAGE_LENGTH)}…`
    : redacted;
}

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
  const rawBase =
    code && code !== message && code !== 'server_error' ? `${code}: ${message}` : message;
  // Redact/truncate the message body, then re-attach the request ID as a known-safe diagnostic.
  const base = sanitizeMessage(rawBase);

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
    return sanitizeMessage(error.message || error.name);
  }

  if (typeof error === 'string') {
    return sanitizeMessage(error);
  }

  if (!isRecord(error)) {
    return GENERIC_STREAM_ERROR;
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

  // Never echo raw provider payloads (JSON.stringify / inspect) to clients or chat history.
  return GENERIC_STREAM_ERROR;
}
