const FILTER_PREFIXES = [
  'from',
  'to',
  'subject',
  'newer_than',
  'older_than',
  'after',
  'before',
  'label',
  'has',
  'in',
  'is',
  'category',
  'filename',
  'cc',
  'bcc',
];

const BOOLEAN_PATTERN = /\b(OR|AND)\b|\(|\)/i;
const TOKEN_PATTERN = /"[^"]+"|\S+/g;

const isFilterToken = (token: string): boolean => {
  const normalized = token.toLowerCase();
  return FILTER_PREFIXES.some(
    (prefix) =>
      normalized.startsWith(`${prefix}:`) ||
      normalized.startsWith(`-${prefix}:`),
  );
};

export const normalizeGmailSearchQuery = (query: string): string => {
  if (BOOLEAN_PATTERN.test(query)) {
    return query;
  }

  const tokens = query.match(TOKEN_PATTERN) ?? [];
  const filters = tokens.filter(isFilterToken);
  const keywords = tokens.filter((token) => !isFilterToken(token));

  if (keywords.length <= 1) {
    return query;
  }

  const keywordGroup = `(${keywords.join(' OR ')})`;
  if (filters.length === 0) {
    return keywordGroup;
  }

  return `${keywordGroup} ${filters.join(' ')}`;
};
