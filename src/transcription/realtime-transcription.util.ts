export function resolveDominantSpeaker(words: Array<{ speaker?: number }>): number | undefined {
  const counts = new Map<number, number>();
  for (const word of words) {
    if (word.speaker === undefined) {
      continue;
    }
    counts.set(word.speaker, (counts.get(word.speaker) ?? 0) + 1);
  }

  let dominant: number | undefined;
  let maxCount = 0;
  for (const [speaker, count] of counts) {
    if (count > maxCount) {
      maxCount = count;
      dominant = speaker;
    }
  }

  return dominant;
}
