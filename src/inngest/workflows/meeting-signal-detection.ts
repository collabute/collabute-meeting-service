export interface BlockerSignalDetection {
  severity: 'low' | 'med' | 'high';
  evidenceSnippet: string;
}

export function detectBlockerSignal(input: {
  summary?: string | null;
  decisions?: string[];
  actionItems?: string[];
}): BlockerSignalDetection | null {
  const chunks = [input.summary ?? '', ...(input.decisions ?? []), ...(input.actionItems ?? [])]
    .map((item) => item.trim())
    .filter(Boolean);
  if (chunks.length === 0) return null;

  const combined = chunks.join('\n');
  const normalized = combined.toLowerCase();
  const keywords = [
    'blocked',
    'blocker',
    'stuck',
    'cannot',
    "can't",
    'dependency',
    'waiting on',
    'escalat',
    'risk',
  ];

  let score = 0;
  for (const keyword of keywords) {
    if (normalized.includes(keyword)) {
      score += 0.11;
    }
  }
  if (/\b(urgent|critical|asap)\b/.test(normalized)) score += 0.18;
  if (/\b(release|deploy|deadline|ship)\b/.test(normalized)) score += 0.14;
  score = Math.min(score, 1);
  if (score < 0.75) return null;

  const evidence =
    chunks.find((chunk) => keywords.some((keyword) => chunk.toLowerCase().includes(keyword))) ??
    chunks[0];
  const severity = score >= 0.9 ? 'high' : score >= 0.82 ? 'med' : 'low';

  return {
    severity,
    evidenceSnippet: evidence.replace(/\s+/g, ' ').trim().slice(0, 220),
  };
}

export interface DecisionRequestDetection {
  title: string;
  question: string;
}

/** Requires explicit decision/approval language — avoids generic "product roadmap" false positives. */
export function detectDecisionRequest(input: {
  summary?: string | null;
  decisions?: string[];
  actionItems?: string[];
}): DecisionRequestDetection | null {
  const chunks = [input.summary ?? '', ...(input.decisions ?? []), ...(input.actionItems ?? [])]
    .map((item) => item.trim())
    .filter(Boolean);
  if (chunks.length === 0) return null;

  const explicitDecisionAsk =
    /\b(need(s)? (a )?decision|decision (is )?required|requires? approval|waiting for approval|waiting (on|for) .{0,60} (to )?(decide|approve|sign[- ]?off)|pending .{0,40} (decision|approval|sign[- ]?off))\b/i;
  const roleDecisionAsk =
    /\b(product manager|engineering manager|tech lead|team lead|project lead)\b.{0,50}\b(need(s)? to|must|should|has to)\b.{0,50}\b(decide|approve|sign[- ]?off|choose)\b/i;

  const match = chunks.find((chunk) => {
    const trimmed = chunk.trim();
    if (trimmed.length < 40) return false;
    return explicitDecisionAsk.test(trimmed) || roleDecisionAsk.test(trimmed);
  });

  if (!match) return null;

  const question = match.replace(/\s+/g, ' ').trim().slice(0, 260);
  return {
    title: 'Decision response needed',
    question,
  };
}
