export const shouldUseCasualRouting = (
  isCasual: boolean,
  historyLength: number,
): boolean => {
  return isCasual && historyLength === 0;
};

const GREETING_PATTERNS = [
  /^(hi|hey|hello|yo|hiya|heya)\b/,
  /\b(what'?s up|whats up|wassup|sup)\b/,
  /\b(how('?s| is) it going|how are you)\b/,
  /\b(good morning|good afternoon|good evening)\b/,
];

const THANKS_PATTERNS = [
  /\b(thanks|thank you|thx)\b/,
  /\b(appreciate it)\b/,
];

const ACK_PATTERNS = [
  /^(ok|okay|cool|nice|got it|sounds good|perfect|great)\b/,
];

function normalizeCasualMessage(message: string): string {
  return message.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function getInstantCasualResponse(
  message: string,
  userName?: string | null,
): string | null {
  const normalized = normalizeCasualMessage(message);
  if (!normalized || normalized.length > 80) {
    return null;
  }

  const firstName = userName?.trim().split(/\s+/)[0] || 'there';

  if (GREETING_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return `Hey ${firstName}! I'm here and ready to help. What's on your mind?`;
  }

  if (THANKS_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return `Anytime, ${firstName}. Let me know what you want to tackle next.`;
  }

  if (ACK_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return `Sounds good. Tell me what you need when you're ready.`;
  }

  return null;
}
