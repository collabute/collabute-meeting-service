export const shouldUseCasualRouting = (isCasual: boolean, historyLength: number): boolean => {
  return isCasual && historyLength === 0;
};

const GREETING_PATTERNS = [
  /^(hi|hey|hello|yo|hiya|heya)(?:[!.?\s]+(?:there|collabute))?[!.?\s]*$/,
  /^(hi|hey|hello|yo|hiya|heya)[!.?\s]+(what'?s up|whats up|wassup|sup)[!.?\s]*$/,
  /^(what'?s up|whats up|wassup|sup)[!.?\s]*$/,
  /^(how('?s| is) it going|how are you)[!.?\s]*$/,
  /^(good morning|good afternoon|good evening)[!.?\s]*$/,
];

const THANKS_PATTERNS = [/^(thanks|thank you|thx)[!.?\s]*$/, /^(appreciate it)[!.?\s]*$/];

const ACK_PATTERNS = [/^(ok|okay|cool|nice|got it|sounds good|perfect|great)[!.?\s]*$/];

const WORK_INTENT_PATTERNS = [
  /\b(meeting|meetings|calendar|schedule|event|events|task|tasks|todo|todos|linear|jira|slack|feedback|project|projects|build|deploy|deployment|vercel|notion|issue|issues|ticket|tickets|summary|transcript|action items?|decision|upcoming|recent|today|tomorrow|free time)\b/,
  /\b(show|check|get|find|list|summarize|create|update|assign|implement|search|what(?:'s| is) my)\b/,
];

function normalizeCasualMessage(message: string): string {
  return message.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function isShortAcknowledgmentMessage(message: string): boolean {
  const normalized = normalizeCasualMessage(message);
  if (!normalized || normalized.length > 40) {
    return false;
  }

  return THANKS_PATTERNS.some((pattern) => pattern.test(normalized)) || ACK_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function getInstantCasualResponse(message: string, userName?: string | null): string | null {
  const normalized = normalizeCasualMessage(message);
  if (!normalized || normalized.length > 80) {
    return null;
  }

  if (WORK_INTENT_PATTERNS.some((pattern) => pattern.test(normalized))) {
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
