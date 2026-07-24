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

export interface ConsecutiveDiarizedWord {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  speaker?: number;
}

export interface ConsecutiveDiarizedGroup {
  text: string;
  start: number;
  end: number;
  speaker?: number;
}

export function splitConsecutiveDiarizedWords(
  words: ConsecutiveDiarizedWord[],
): ConsecutiveDiarizedGroup[] {
  const groups: ConsecutiveDiarizedGroup[] = [];
  for (const word of words) {
    const text = (word.punctuated_word || word.word || '').trim();
    if (!text) continue;
    const start = word.start ?? groups.at(-1)?.end ?? 0;
    const end = word.end ?? start;
    const last = groups.at(-1);
    if (last && last.speaker === word.speaker) {
      last.text = `${last.text} ${text}`;
      last.end = end;
    } else {
      groups.push({ text, start, end, speaker: word.speaker });
    }
  }
  return groups;
}
