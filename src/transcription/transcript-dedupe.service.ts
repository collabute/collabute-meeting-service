import { Injectable } from '@nestjs/common';
import type { RealtimeTranscriptPayload } from './transcription.types';

interface SystemSegment {
  startTime: number;
  endTime: number;
  text: string;
  normalized: string;
  createdAt: number;
}

interface RecentFinalSegment {
  source: 'system' | 'microphone';
  startTime: number;
  endTime: number;
  normalized: string;
  createdAt: number;
}

interface DedupeEvaluation {
  matched: boolean;
  bestScore: number;
  candidateCount: number;
}

@Injectable()
export class TranscriptDedupeService {
  private readonly byMeeting = new Map<string, SystemSegment[]>();
  private readonly recentByMeeting = new Map<string, RecentFinalSegment[]>();

  clearMeeting(meetingId: string): void {
    this.byMeeting.delete(meetingId);
    this.recentByMeeting.delete(meetingId);
  }

  rememberSystemSegment(segment: RealtimeTranscriptPayload): void {
    if (segment.source !== 'system' || !segment.isFinal) return;

    const normalized = this.normalize(segment.text);
    if (!normalized) return;

    const list = this.byMeeting.get(segment.meetingId) ?? [];
    list.push({
      startTime: segment.startTime,
      endTime: segment.endTime,
      text: segment.text,
      normalized,
      createdAt: Date.now(),
    });
    this.byMeeting.set(segment.meetingId, this.prune(list));
  }

  rememberFinalSegment(segment: RealtimeTranscriptPayload): void {
    if (!segment.isFinal) return;

    const normalized = this.normalize(segment.text);
    if (!normalized) return;

    const list = this.recentByMeeting.get(segment.meetingId) ?? [];
    list.push({
      source: segment.source,
      startTime: segment.startTime,
      endTime: segment.endTime,
      normalized,
      createdAt: Date.now(),
    });
    this.recentByMeeting.set(segment.meetingId, this.pruneRecentFinals(list));
  }

  isLikelySameSourceRepeat(
    segment: RealtimeTranscriptPayload,
    windowSeconds = 3,
    similarityThreshold = 0.9,
  ): boolean {
    return this.evaluateSameSourceRepeat(
      segment,
      windowSeconds,
      similarityThreshold,
    ).matched;
  }

  evaluateSameSourceRepeat(
    segment: RealtimeTranscriptPayload,
    windowSeconds = 3,
    similarityThreshold = 0.9,
  ): DedupeEvaluation {
    if (!segment.isFinal) {
      return { matched: false, bestScore: 0, candidateCount: 0 };
    }

    const normalized = this.normalize(segment.text);
    if (!normalized || normalized.length < 12) {
      return { matched: false, bestScore: 0, candidateCount: 0 };
    }

    const list = this.recentByMeeting.get(segment.meetingId) ?? [];
    let bestScore = 0;
    let candidateCount = 0;
    for (const candidate of list) {
      if (candidate.source !== segment.source) continue;

      const closeInTime =
        this.isTemporallyClose(
          segment.startTime,
          segment.endTime,
          candidate.startTime,
          candidate.endTime,
          windowSeconds,
        ) || this.isCloseByArrival(candidate.createdAt, windowSeconds);

      if (!closeInTime) continue;
      candidateCount += 1;

      const score = this.textSimilarity(normalized, candidate.normalized);
      bestScore = Math.max(bestScore, score);
      if (score >= similarityThreshold) {
        return { matched: true, bestScore, candidateCount };
      }
    }

    return { matched: false, bestScore, candidateCount };
  }

  isLikelySystemEcho(
    segment: RealtimeTranscriptPayload,
    windowSeconds = 1.5,
    similarityThreshold = 0.85,
  ): boolean {
    return this.evaluateSystemEcho(
      segment,
      windowSeconds,
      similarityThreshold,
    ).matched;
  }

  evaluateSystemEcho(
    segment: RealtimeTranscriptPayload,
    windowSeconds = 1.5,
    similarityThreshold = 0.85,
  ): DedupeEvaluation {
    if (segment.source !== 'microphone' || !segment.isFinal) {
      return { matched: false, bestScore: 0, candidateCount: 0 };
    }

    const normalized = this.normalize(segment.text);
    if (!normalized || normalized.length < 8) {
      return { matched: false, bestScore: 0, candidateCount: 0 };
    }

    const list = this.byMeeting.get(segment.meetingId) ?? [];
    let bestScore = 0;
    let candidateCount = 0;
    for (const candidate of list) {
      const closeInTime =
        this.isTemporallyClose(
          segment.startTime,
          segment.endTime,
          candidate.startTime,
          candidate.endTime,
          windowSeconds,
        ) || this.isCloseByArrival(candidate.createdAt, windowSeconds);

      if (!closeInTime) continue;
      candidateCount += 1;

      const score = this.textSimilarity(normalized, candidate.normalized);
      bestScore = Math.max(bestScore, score);
      if (score >= similarityThreshold) {
        return { matched: true, bestScore, candidateCount };
      }
    }

    return { matched: false, bestScore, candidateCount };
  }

  private prune(list: SystemSegment[]): SystemSegment[] {
    const now = Date.now();
    const ttlMs = 20_000;
    return list.filter((s) => now - s.createdAt <= ttlMs);
  }

  private pruneRecentFinals(list: RecentFinalSegment[]): RecentFinalSegment[] {
    const now = Date.now();
    const ttlMs = 12_000;
    return list.filter((s) => now - s.createdAt <= ttlMs);
  }

  private isTemporallyClose(
    aStart: number,
    aEnd: number,
    bStart: number,
    bEnd: number,
    windowSeconds: number,
  ): boolean {
    if (Math.abs(aStart - bStart) <= windowSeconds) return true;
    if (Math.abs(aEnd - bEnd) <= windowSeconds) return true;

    const aWindowStart = aStart - windowSeconds;
    const aWindowEnd = aEnd + windowSeconds;
    const bWindowStart = bStart - windowSeconds;
    const bWindowEnd = bEnd + windowSeconds;
    return aWindowStart <= bWindowEnd && bWindowStart <= aWindowEnd;
  }

  private isCloseByArrival(
    candidateCreatedAt: number,
    windowSeconds: number,
  ): boolean {
    const now = Date.now();
    const maxAgeMs = Math.max(windowSeconds * 2500, 3000);
    return now - candidateCreatedAt <= maxAgeMs;
  }

  private normalize(input: string): string {
    return input
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private textSimilarity(a: string, b: string): number {
    if (a === b) return 1;

    const tokenScore = this.jaccardTokens(a, b);
    const bigramScore = this.sorensenDiceBigrams(a, b);
    const containmentScore = this.tokenContainment(a, b);
    const containBoost =
      (a.length > 20 && b.includes(a)) || (b.length > 20 && a.includes(b))
        ? 0.95
        : 0;

    const weighted = (tokenScore + bigramScore + containmentScore) / 3;
    return Math.max(
      weighted,
      containBoost,
      containmentScore >= 0.9 ? containmentScore : 0,
    );
  }

  private jaccardTokens(a: string, b: string): number {
    const aTokens = new Set(a.split(' '));
    const bTokens = new Set(b.split(' '));
    if (aTokens.size === 0 || bTokens.size === 0) return 0;

    let intersection = 0;
    for (const token of aTokens) {
      if (bTokens.has(token)) intersection += 1;
    }
    const union = aTokens.size + bTokens.size - intersection;
    if (union === 0) return 0;
    return intersection / union;
  }

  private sorensenDiceBigrams(a: string, b: string): number {
    const aBigrams = this.bigrams(a);
    const bBigrams = this.bigrams(b);
    if (aBigrams.length === 0 || bBigrams.length === 0) return 0;

    const freq = new Map<string, number>();
    for (const gram of aBigrams) {
      freq.set(gram, (freq.get(gram) ?? 0) + 1);
    }

    let overlap = 0;
    for (const gram of bBigrams) {
      const count = freq.get(gram) ?? 0;
      if (count > 0) {
        overlap += 1;
        freq.set(gram, count - 1);
      }
    }

    return (2 * overlap) / (aBigrams.length + bBigrams.length);
  }

  private bigrams(s: string): string[] {
    const clean = s.replace(/\s+/g, ' ');
    if (clean.length < 2) return [];
    const out: string[] = [];
    for (let i = 0; i < clean.length - 1; i++) {
      out.push(clean.slice(i, i + 2));
    }
    return out;
  }

  private tokenContainment(a: string, b: string): number {
    const aTokens = a.split(' ').filter(Boolean);
    const bTokens = b.split(' ').filter(Boolean);
    if (aTokens.length === 0 || bTokens.length === 0) return 0;

    const [shorter, longer] =
      aTokens.length <= bTokens.length ? [aTokens, bTokens] : [bTokens, aTokens];

    const freq = new Map<string, number>();
    for (const token of longer) {
      freq.set(token, (freq.get(token) ?? 0) + 1);
    }

    let matched = 0;
    for (const token of shorter) {
      const count = freq.get(token) ?? 0;
      if (count > 0) {
        matched += 1;
        freq.set(token, count - 1);
      }
    }

    return matched / shorter.length;
  }
}
