import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis';
import { TranscriptStoreService } from '../transcript-store';
import { TRANSCRIPT_KEYS, TRANSCRIPT_TTL } from '../transcript-store/transcript-store.types';
import { SpeakerNamingService } from './speaker-naming.service';
import { applySpeakerNames } from './speaker-naming.util';

/** Shortest time between two naming runs for one meeting. */
export const LIVE_NAMING_INTERVAL_MS = 45_000;
/** Wait after the first room voice before the first run, so there's some transcript to read. */
export const LIVE_NAMING_FIRST_DELAY_MS = 20_000;
/** Most naming runs one meeting can trigger. */
export const LIVE_NAMING_MAX_RUNS = 40;
const SET_IF_ABSENT = "return redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])";
/** Meetings with no new room voice for this long are forgotten. */
const STATE_IDLE_MS = 30 * 60 * 1000;

export type SpeakerNamesEmitter = (names: Record<string, string>) => void;

interface MeetingNamingState {
  organizationId: string;
  emit: SpeakerNamesEmitter;
  timer?: NodeJS.Timeout;
  running: boolean;
  /** New final room-voice text arrived since the last run. */
  dirty: boolean;
  runs: number;
  lastRunAt: number;
  lastNoteAt: number;
}

/**
 * Names meeting-room voices while the meeting is still going, so "Speaker 2"
 * becomes "Sara" soon after she introduces herself. Uses the same prompt and
 * checks as the end-of-meeting naming. A voice keeps the first name it gets.
 * The saved transcript is still named by the end-of-meeting pass.
 */
@Injectable()
export class LiveSpeakerNamingService implements OnModuleDestroy {
  private readonly logger = new Logger(LiveSpeakerNamingService.name);
  private readonly states = new Map<string, MeetingNamingState>();

  constructor(
    private readonly naming: SpeakerNamingService,
    private readonly transcriptStore: TranscriptStoreService,
    private readonly redis: RedisService,
  ) {}

  onModuleDestroy(): void {
    for (const meetingId of [...this.states.keys()]) this.forget(meetingId);
  }

  /** Called for every final room-voice transcript line. */
  noteRoomVoice(meetingId: string, organizationId: string, emit: SpeakerNamesEmitter): void {
    if (!this.redis.isAvailable()) return;
    const now = Date.now();
    this.sweep(now);
    let state = this.states.get(meetingId);
    if (!state) {
      state = {
        organizationId,
        emit,
        running: false,
        dirty: false,
        runs: 0,
        lastRunAt: 0,
        lastNoteAt: now,
      };
      this.states.set(meetingId, state);
    }
    state.emit = emit;
    state.dirty = true;
    state.lastNoteAt = now;
    this.schedule(meetingId, state);
  }

  /** The names found so far, by speaker label. */
  async getNames(meetingId: string): Promise<Record<string, string>> {
    if (!this.redis.isAvailable()) return {};
    return (await this.redis.hgetall(TRANSCRIPT_KEYS.speakerNames(meetingId))) ?? {};
  }

  forget(meetingId: string): void {
    const state = this.states.get(meetingId);
    if (state?.timer) clearTimeout(state.timer);
    this.states.delete(meetingId);
  }

  private sweep(now: number): void {
    for (const [meetingId, state] of this.states) {
      if (!state.running && now - state.lastNoteAt > STATE_IDLE_MS) this.forget(meetingId);
    }
  }

  private schedule(meetingId: string, state: MeetingNamingState): void {
    if (state.timer || state.running || state.runs >= LIVE_NAMING_MAX_RUNS) return;
    const now = Date.now();
    const due = state.lastRunAt
      ? state.lastRunAt + LIVE_NAMING_INTERVAL_MS
      : now + LIVE_NAMING_FIRST_DELAY_MS;
    state.timer = setTimeout(() => void this.run(meetingId, state), Math.max(0, due - now));
    state.timer.unref?.();
  }

  private async run(meetingId: string, state: MeetingNamingState): Promise<void> {
    state.timer = undefined;
    if (this.states.get(meetingId) !== state || !state.dirty) return;
    state.dirty = false;
    state.running = true;
    state.runs += 1;
    state.lastRunAt = Date.now();
    try {
      const known = await this.getNames(meetingId);
      const chunks = await this.transcriptStore.getStructuredChunks(meetingId);
      const named = applySpeakerNames(chunks, new Map(Object.entries(known)));
      const found = await this.naming.nameSpeakers(meetingId, state.organizationId, named);
      const added = [...found].filter(([label]) => !known[label]);
      if (added.length === 0) return;

      const key = TRANSCRIPT_KEYS.speakerNames(meetingId);
      for (const [label, name] of added) {
        // HSETNX: a voice keeps the first name any instance gave it.
        await this.redis.evalScript(SET_IF_ABSENT, [key], [label, name]);
      }
      await this.redis.expire(key, TRANSCRIPT_TTL);
      const names = await this.getNames(meetingId);
      if (Object.keys(names).length === Object.keys(known).length) return;
      this.logger.log(`Named ${added.length} room voice(s) live for meeting ${meetingId}`);
      state.emit(names);
    } catch (error) {
      this.logger.warn(
        `Live speaker naming failed for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      state.running = false;
      if (state.dirty) this.schedule(meetingId, state);
    }
  }
}
