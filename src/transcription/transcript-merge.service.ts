import { Injectable } from '@nestjs/common';
import type { RealtimeTranscriptPayload } from './transcription.types';

type Source = 'system' | 'microphone';

interface PendingSegment extends RealtimeTranscriptPayload {
  sourceSequence: number;
  receivedAt: number;
}

interface MeetingBuffer {
  pending: PendingSegment[];
  sourceSequence: Record<Source, number>;
}

@Injectable()
export class TranscriptMergeService {
  private readonly meetings = new Map<string, MeetingBuffer>();

  enqueue(
    segment: RealtimeTranscriptPayload,
    reorderWindowMs = 1200,
  ): RealtimeTranscriptPayload[] {
    const meeting = this.getMeeting(segment.meetingId);
    const source = segment.source;
    const nextSeq = ++meeting.sourceSequence[source];

    const pending: PendingSegment = {
      ...segment,
      sourceSequence: nextSeq,
      receivedAt: Date.now(),
    };
    meeting.pending.push(pending);

    return this.flushReady(segment.meetingId, reorderWindowMs);
  }

  flushMeeting(meetingId: string): RealtimeTranscriptPayload[] {
    const meeting = this.meetings.get(meetingId);
    if (!meeting || meeting.pending.length === 0) {
      return [];
    }

    const out = [...meeting.pending]
      .sort((a, b) => this.compareSegments(a, b))
      .map((seg) => this.stripInternal(seg));
    meeting.pending = [];
    return out;
  }

  private flushReady(
    meetingId: string,
    reorderWindowMs: number,
  ): RealtimeTranscriptPayload[] {
    const meeting = this.meetings.get(meetingId);
    if (!meeting || meeting.pending.length === 0) {
      return [];
    }

    const newestStartSec = Math.max(...meeting.pending.map((s) => s.startTime));
    const thresholdSec = newestStartSec - reorderWindowMs / 1000;

    const ready = meeting.pending.filter((s) => s.startTime <= thresholdSec);
    if (ready.length === 0) {
      return [];
    }

    const readySet = new Set(ready.map((s) => `${s.source}:${s.sourceSequence}`));
    meeting.pending = meeting.pending.filter(
      (s) => !readySet.has(`${s.source}:${s.sourceSequence}`),
    );

    return ready
      .sort((a, b) => this.compareSegments(a, b))
      .map((seg) => this.stripInternal(seg));
  }

  private compareSegments(a: PendingSegment, b: PendingSegment): number {
    if (a.startTime !== b.startTime) {
      return a.startTime - b.startTime;
    }

    if (a.source !== b.source) {
      return a.source === 'microphone' ? -1 : 1;
    }

    return a.sourceSequence - b.sourceSequence;
  }

  private getMeeting(meetingId: string): MeetingBuffer {
    const existing = this.meetings.get(meetingId);
    if (existing) {
      return existing;
    }

    const created: MeetingBuffer = {
      pending: [],
      sourceSequence: { microphone: 0, system: 0 },
    };
    this.meetings.set(meetingId, created);
    return created;
  }

  private stripInternal(segment: PendingSegment): RealtimeTranscriptPayload {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { sourceSequence, receivedAt, ...rest } = segment;
    return rest;
  }
}
