export interface PiiRedactionResult {
  redacted: string;
  detected: Array<{ type: string; count: number }>;
}

interface RedactPiiOptions {
  keepEmails?: boolean;
}

type PatternRule = {
  type: string;
  regex: RegExp;
  replacement: string;
};

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_REGEX = /\b(?:\+?\d{1,3}[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4})\b/g;
const SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/g;
const CREDIT_CARD_CANDIDATE_REGEX = /\b(?:\d[ -]*?){13,19}\b/g;

const STATIC_PATTERN_RULES: PatternRule[] = [
  {
    type: 'email',
    regex: EMAIL_REGEX,
    replacement: '[redacted:email]',
  },
  {
    type: 'phone',
    regex: PHONE_REGEX,
    replacement: '[redacted:phone]',
  },
  {
    type: 'ssn',
    regex: SSN_REGEX,
    replacement: '[redacted:ssn]',
  },
  {
    type: 'apiKey',
    regex:
      /\b(?:sk|pk)_[A-Za-z0-9_-]{16,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{12,}\b|\bapi[_-]?key\b\s*[:=]\s*[A-Za-z0-9._-]{8,}|\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
    replacement: '[redacted:api-key]',
  },
];

const countMatches = (text: string, regex: RegExp): number => {
  const matches = text.match(regex);
  regex.lastIndex = 0;
  return matches?.length ?? 0;
};

const luhnCheck = (digits: string): boolean => {
  let sum = 0;
  let shouldDouble = false;

  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (Number.isNaN(digit)) {
      return false;
    }
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }

  return sum % 10 === 0;
};

const redactCreditCards = (text: string): { redacted: string; count: number } => {
  let count = 0;
  const redacted = text.replace(CREDIT_CARD_CANDIDATE_REGEX, (match) => {
    const digits = match.replace(/[^\d]/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnCheck(digits)) {
      return match;
    }

    count += 1;
    return '[redacted:credit-card]';
  });

  return { redacted, count };
};

export function redactPii(text: string, options: RedactPiiOptions = {}): PiiRedactionResult {
  if (!text) {
    return { redacted: '', detected: [] };
  }

  let redacted = text;
  const detected: Array<{ type: string; count: number }> = [];

  for (const rule of STATIC_PATTERN_RULES) {
    if (options.keepEmails && rule.type === 'email') {
      continue;
    }

    const count = countMatches(redacted, rule.regex);
    if (count === 0) {
      continue;
    }

    redacted = redacted.replace(rule.regex, rule.replacement);
    detected.push({ type: rule.type, count });
  }

  const creditCards = redactCreditCards(redacted);
  if (creditCards.count > 0) {
    redacted = creditCards.redacted;
    detected.push({ type: 'creditCard', count: creditCards.count });
  }

  return { redacted, detected };
}

export function redactPiiInUnknown<T>(value: T, options: RedactPiiOptions = {}): T {
  if (typeof value === 'string') {
    return redactPii(value, options).redacted as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPiiInUnknown(item, options)) as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entryValue]) => [
        key,
        redactPiiInUnknown(entryValue, options),
      ]),
    ) as T;
  }
  return value;
}
