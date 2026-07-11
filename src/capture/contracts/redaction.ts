const SENSITIVE_KEY =
  /authorization|api[-_]?key|secret|token|password|passcode|download[-_]?url|meeting[-_]?url/i;

export const REDACTED = '[REDACTED]';

export function redactSensitiveValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveValue(entry));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        SENSITIVE_KEY.test(key) ? REDACTED : redactSensitiveValue(entry),
      ]),
    );
  }

  return value;
}

export function safeProviderErrorMessage(status: number, operation: string): string {
  return `Meeting capture provider request failed (${operation}, HTTP ${status})`;
}
