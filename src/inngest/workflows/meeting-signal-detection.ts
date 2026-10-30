export interface BlockerSignalDetection {
  severity: 'low' | 'med' | 'high';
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

  const severity = score >= 0.9 ? 'high' : score >= 0.82 ? 'med' : 'low';

  return { severity };
}
