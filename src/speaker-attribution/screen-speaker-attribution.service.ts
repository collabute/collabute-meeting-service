import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DrizzleService, meetings, user } from '../database';
import { RedisService } from '../redis';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import type { SpeakerObservationEvent } from './screen-speaker-attribution.schemas';
import {
  ACTIVE_SPEAKER_HOLD_MS,
  attributeScreenSpeakers,
  buildActiveSpeakerIntervals,
  preferredSpellings,
  resolveSegmentSpeaker,
  selfSpeakerNames,
  speakerNameKey,
  type VoiceSegment,
} from './screen-speaker-attribution.engine';

const SCREEN_SPEAKER_TTL_SECONDS = 7 * 24 * 60 * 60;
/** About 8 hours of 2 s heartbeats plus roster updates. */
const MAX_TIMELINE_EVENTS = 20_000;
const MAX_SEGMENTS = 10_000;
/** Bindings are recomputed at most this often per meeting, after new segments or observations. */
const RECOMPUTE_DEBOUNCE_MS = 1_500;
const MAX_OBSERVATION_AGE_MS = 12 * 60 * 60 * 1000;
const FUTURE_CLOCK_SKEW_MS = 10 * 60 * 1000;
const OWNER_NAME_CACHE_MS = 10 * 60 * 1000;
const MAX_CACHED_MEETINGS = 1_000;

export const SCREEN_SPEAKER_KEYS = {
  /** Desktop speaker observations: sorted set scored by observedAt. */
  timeline: (meetingId: string) => `screen-speakers:meeting:${meetingId}:timeline`,
  /** Final remote segments heard live: list of VoiceSegment JSON. */
  segments: (meetingId: string) => `screen-speakers:meeting:${meetingId}:segments`,
  /** Current bindings, lag, self names and spellings: ScreenSpeakerState JSON. */
  state: (meetingId: string) => `screen-speakers:meeting:${meetingId}:state`,
} as const;

interface ScreenSpeakerState {
  bindings: Record<string, string>;
  lagMs: number;
  selfNames: string[];
  /** Name key -> most frequent spelling over the whole meeting. */
  spellings: Record<string, string>;
}

export interface ScreenSegmentName {
  observed: boolean;
  name: string | null;
  /** The name comes from this segment's own evidence, not the voice's binding. */
  override: boolean;
}

export type ScreenSpeakerNamesListener = (meetingId: string, names: Record<string, string>) => void;

function toMilliseconds(value: number): number {
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

function parseMembers<T>(members: string[]): T[] {
  return members.flatMap((member) => {
    try {
      return [JSON.parse(member) as T];
    } catch {
      return [];
    }
  });
}

function sameNames(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

/**
 * Names remote voices from what the desktop app sees in the meeting window:
 * each diarized voice is bound to the name highlighted while it speaks,
 * by evidence gathered over the whole meeting (see the engine).
 */
@Injectable()
export class ScreenSpeakerAttributionService implements OnModuleDestroy {
  private readonly logger = new Logger(ScreenSpeakerAttributionService.name);
  private readonly observedMeetings = new Set<string>();
  private readonly ownerNames = new Map<string, { value: string | null; expiresAt: number }>();
  private readonly recomputes = new Map<
    string,
    { timer?: NodeJS.Timeout; running: boolean; dirty: boolean }
  >();
  private listener: ScreenSpeakerNamesListener | null = null;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly redis: RedisService,
  ) {}

  onModuleDestroy(): void {
    for (const entry of this.recomputes.values()) clearTimeout(entry.timer);
    this.recomputes.clear();
  }

  /** Called with the full screen-bound map whenever a meeting's bindings change. */
  onNamesChanged(listener: ScreenSpeakerNamesListener): void {
    this.listener = listener;
  }

  async ingest(meetingId: string, events: SpeakerObservationEvent[]): Promise<number> {
    if (!this.redis.isAvailable()) throw new Error('Speaker observations need Redis');
    const now = Date.now();
    if (
      events.some(
        (event) =>
          event.observedAt < now - MAX_OBSERVATION_AGE_MS ||
          event.observedAt > now + FUTURE_CLOCK_SKEW_MS,
      )
    ) {
      throw new Error('Speaker observations are outside the accepted time window');
    }
    const key = SCREEN_SPEAKER_KEYS.timeline(meetingId);
    await this.redis.zaddMany(
      key,
      events.map((event) => [event.observedAt, JSON.stringify(event)]),
    );
    await this.redis.zremRangeByRank(key, 0, -(MAX_TIMELINE_EVENTS + 1));
    await this.redis.expire(key, SCREEN_SPEAKER_TTL_SECONDS);
    this.rememberObserved(meetingId);
    this.scheduleRecompute(meetingId);
    return events.length;
  }

  async hasObservations(meetingId: string): Promise<boolean> {
    if (this.observedMeetings.has(meetingId)) return true;
    if (!this.redis.isAvailable()) return false;
    if (!(await this.redis.exists(SCREEN_SPEAKER_KEYS.timeline(meetingId)))) return false;
    this.rememberObserved(meetingId);
    return true;
  }

  /**
   * Records a final remote segment heard live and names it from the bindings
   * so far. `observed` is false while the meeting has no desktop observations.
   */
  async noteSegment(segment: VoiceSegment & { meetingId: string }): Promise<ScreenSegmentName> {
    const unobserved = { observed: false, name: null, override: false };
    if (!this.redis.isAvailable() || !segment.speaker.startsWith('them-')) return unobserved;
    const { meetingId, ...voiceSegment } = segment;
    const key = SCREEN_SPEAKER_KEYS.segments(meetingId);
    await this.redis.rpush(key, JSON.stringify(voiceSegment));
    await this.redis.ltrim(key, -MAX_SEGMENTS, -1);
    await this.redis.expire(key, SCREEN_SPEAKER_TTL_SECONDS);
    if (!(await this.hasObservations(meetingId))) return unobserved;

    this.scheduleRecompute(meetingId);
    const [state, ownerName] = await Promise.all([
      this.loadState(meetingId),
      this.ownerName(meetingId),
    ]);
    const events = await this.loadTimeline(
      meetingId,
      voiceSegment.startMs + state.lagMs - ACTIVE_SPEAKER_HOLD_MS,
      voiceSegment.endMs + state.lagMs,
    );
    const intervals = buildActiveSpeakerIntervals(events, [
      ...state.selfNames,
      ...selfSpeakerNames(events),
      ownerName,
    ]);
    const bindingKeys = Object.fromEntries(
      Object.entries(state.bindings).map(([voice, name]) => [voice, speakerNameKey(name)]),
    );
    const resolved = resolveSegmentSpeaker(intervals, voiceSegment, state.lagMs, bindingKeys);
    if (!resolved) return { observed: true, name: null, override: false };
    if (!resolved.override) {
      return { observed: true, name: state.bindings[voiceSegment.speaker]!, override: false };
    }
    return {
      observed: true,
      name:
        state.spellings[resolved.key] ??
        preferredSpellings(events).get(resolved.key) ??
        resolved.key,
      override: true,
    };
  }

  /** Voice label -> name, from screen evidence only. */
  async getNames(meetingId: string): Promise<Record<string, string>> {
    if (!this.redis.isAvailable()) return {};
    return (await this.loadState(meetingId)).bindings;
  }

  /**
   * The end-of-meeting pass: names every remote system-audio chunk from the
   * whole meeting's evidence, replacing names given automatically before it.
   */
  async finalizeChunks(
    meetingId: string,
    chunks: StoredTranscriptChunk[],
  ): Promise<StoredTranscriptChunk[]> {
    if (!(await this.hasObservations(meetingId))) return chunks;
    const isRemote = (chunk: StoredTranscriptChunk) =>
      (chunk.source ?? 'system') === 'system' && chunk.speaker.startsWith('them-');
    const toSegment = (chunk: StoredTranscriptChunk): VoiceSegment => ({
      speaker: chunk.speaker,
      startMs: toMilliseconds(chunk.startTime),
      endMs: toMilliseconds(chunk.endTime),
    });
    const [events, state, ownerName] = await Promise.all([
      this.loadTimeline(meetingId),
      this.loadState(meetingId),
      this.ownerName(meetingId),
    ]);
    const result = attributeScreenSpeakers({
      observations: events,
      segments: chunks.filter(isRemote).map(toSegment),
      excludedNames: [ownerName],
      previousBindings: state.bindings,
    });
    let renamed = 0;
    const named = chunks.map((chunk) => {
      if (!isRemote(chunk)) return chunk;
      const resolved = resolveSegmentSpeaker(
        result.intervals,
        toSegment(chunk),
        result.lagMs,
        result.bindingKeys,
      );
      const name = resolved && (result.spellings.get(resolved.key) ?? resolved.key);
      if (!name || name === chunk.speakerDisplayName) return chunk;
      renamed += 1;
      return { ...chunk, speakerDisplayName: name };
    });
    this.logger.log(
      `Screen speaker pass for meeting ${meetingId}: ${Object.keys(result.bindings).length} voice(s) bound, lag ${result.lagMs} ms, ${renamed} line(s) renamed`,
    );
    return named;
  }

  private scheduleRecompute(meetingId: string): void {
    const entry = this.recomputes.get(meetingId) ?? { running: false, dirty: false };
    this.recomputes.set(meetingId, entry);
    if (entry.running) {
      entry.dirty = true;
      return;
    }
    if (entry.timer) return;
    entry.timer = setTimeout(() => void this.runRecompute(meetingId, entry), RECOMPUTE_DEBOUNCE_MS);
    entry.timer.unref?.();
  }

  private async runRecompute(
    meetingId: string,
    entry: { timer?: NodeJS.Timeout; running: boolean; dirty: boolean },
  ): Promise<void> {
    entry.timer = undefined;
    entry.running = true;
    entry.dirty = false;
    try {
      await this.recompute(meetingId);
    } catch (error) {
      this.logger.warn(
        `Screen speaker binding failed for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      entry.running = false;
      if (entry.dirty) this.scheduleRecompute(meetingId);
      else this.recomputes.delete(meetingId);
    }
  }

  private async recompute(meetingId: string): Promise<void> {
    if (!this.redis.isAvailable()) return;
    const [events, segmentMembers, state, ownerName] = await Promise.all([
      this.loadTimeline(meetingId),
      this.redis.lrange(SCREEN_SPEAKER_KEYS.segments(meetingId), 0, -1),
      this.loadState(meetingId),
      this.ownerName(meetingId),
    ]);
    const result = attributeScreenSpeakers({
      observations: events,
      segments: parseMembers<VoiceSegment>(segmentMembers),
      excludedNames: [ownerName],
      previousBindings: state.bindings,
    });
    const next: ScreenSpeakerState = {
      bindings: result.bindings,
      lagMs: result.lagMs,
      selfNames: selfSpeakerNames(events),
      spellings: Object.fromEntries(result.spellings),
    };
    await this.redis.set(
      SCREEN_SPEAKER_KEYS.state(meetingId),
      JSON.stringify(next),
      SCREEN_SPEAKER_TTL_SECONDS,
    );
    if (sameNames(state.bindings, next.bindings)) return;
    this.logger.log(
      `Screen-bound ${Object.keys(next.bindings).length} voice(s) for meeting ${meetingId} (lag ${next.lagMs} ms)`,
    );
    this.listener?.(meetingId, next.bindings);
  }

  private async loadState(meetingId: string): Promise<ScreenSpeakerState> {
    const stored = await this.redis.getJSON<ScreenSpeakerState>(
      SCREEN_SPEAKER_KEYS.state(meetingId),
    );
    return {
      bindings: stored?.bindings ?? {},
      lagMs: stored?.lagMs ?? 0,
      selfNames: stored?.selfNames ?? [],
      spellings: stored?.spellings ?? {},
    };
  }

  private async loadTimeline(
    meetingId: string,
    fromMs: number | string = '-inf',
    toMs: number | string = '+inf',
  ): Promise<SpeakerObservationEvent[]> {
    return parseMembers<SpeakerObservationEvent>(
      await this.redis.zrangeByScore(SCREEN_SPEAKER_KEYS.timeline(meetingId), fromMs, toMs),
    );
  }

  /** The meeting owner is the local user, so their account name never names a remote voice. */
  private async ownerName(meetingId: string): Promise<string | null> {
    const cached = this.ownerNames.get(meetingId);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const [row] = await this.drizzle.db
        .select({ name: user.name })
        .from(meetings)
        .innerJoin(user, eq(user.id, meetings.createdBy))
        .where(eq(meetings.id, meetingId))
        .limit(1);
      const value = row?.name?.trim() || null;
      if (this.ownerNames.size >= MAX_CACHED_MEETINGS) this.ownerNames.clear();
      this.ownerNames.set(meetingId, { value, expiresAt: Date.now() + OWNER_NAME_CACHE_MS });
      return value;
    } catch (error) {
      this.logger.warn(
        `Meeting owner name lookup failed for ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private rememberObserved(meetingId: string): void {
    if (this.observedMeetings.size >= MAX_CACHED_MEETINGS) this.observedMeetings.clear();
    this.observedMeetings.add(meetingId);
  }
}
