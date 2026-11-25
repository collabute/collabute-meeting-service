import type { DrizzleService } from '../database';
import type { RedisService } from '../redis';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import type { SpeakerLabel } from '../transcription/transcription.types';
import type { SpeakerObservationEvent } from './screen-speaker-attribution.schemas';
import {
  SCREEN_SPEAKER_KEYS,
  ScreenSpeakerAttributionService,
} from './screen-speaker-attribution.service';

function fakeRedis() {
  const sortedSets = new Map<string, Array<[number, string]>>();
  const lists = new Map<string, string[]>();
  const strings = new Map<string, string>();
  const bound = (value: number | string) =>
    value === '-inf' ? -Infinity : value === '+inf' ? Infinity : Number(value);
  return {
    sortedSets,
    lists,
    redis: {
      isAvailable: () => true,
      zaddMany: jest.fn(async (key: string, entries: Array<[number, string]>) => {
        const set = sortedSets.get(key) ?? [];
        for (const [score, member] of entries) {
          if (!set.some(([, existing]) => existing === member)) set.push([score, member]);
        }
        sortedSets.set(
          key,
          set.sort((left, right) => left[0] - right[0]),
        );
      }),
      zremRangeByRank: jest.fn(async (key: string, start: number, stop: number) => {
        const set = sortedSets.get(key) ?? [];
        const end = stop < 0 ? set.length + stop : stop;
        if (end >= start) set.splice(start, end - start + 1);
      }),
      zrangeByScore: jest.fn(async (key: string, min: number | string, max: number | string) =>
        (sortedSets.get(key) ?? [])
          .filter(([score]) => score >= bound(min) && score <= bound(max))
          .map(([, member]) => member),
      ),
      rpush: jest.fn(async (key: string, ...values: string[]) => {
        const list = [...(lists.get(key) ?? []), ...values];
        lists.set(key, list);
        return list.length;
      }),
      ltrim: jest.fn(async (key: string, start: number) => {
        lists.set(key, (lists.get(key) ?? []).slice(start));
      }),
      lrange: jest.fn(async (key: string) => lists.get(key) ?? []),
      expire: jest.fn(async () => undefined),
      exists: jest.fn(async (key: string) => sortedSets.has(key) || lists.has(key)),
      set: jest.fn(async (key: string, value: string) => {
        strings.set(key, value);
      }),
      getJSON: jest.fn(async (key: string) =>
        strings.has(key) ? JSON.parse(strings.get(key)!) : null,
      ),
    },
  };
}

function setup(ownerName: string | null = 'Behrooz Evans') {
  const { redis, sortedSets, lists } = fakeRedis();
  const limit = jest.fn(async () => (ownerName ? [{ name: ownerName }] : []));
  const drizzle = {
    db: {
      select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit }) }) }) }),
    },
  };
  const service = new ScreenSpeakerAttributionService(
    drizzle as unknown as DrizzleService,
    redis as unknown as RedisService,
  );
  const listener = jest.fn();
  service.onNamesChanged(listener);
  return { service, listener, sortedSets, lists };
}

function conversation(start: number) {
  const turns = Array.from({ length: 6 }, (_, index) => ({
    speaker: (index % 2 === 0 ? 'them-0' : 'them-1') as SpeakerLabel,
    name: index % 2 === 0 ? 'Alice' : 'Behrooz Evans',
    startMs: start + index * 4_300,
    endMs: start + index * 4_300 + 4_000,
  }));
  turns[1]!.name = 'Bob';
  turns[3]!.name = 'Bob';
  turns[5]!.name = 'Bob';
  const events: SpeakerObservationEvent[] = turns.flatMap((turn) => [
    { type: 'ACTIVE_SPEAKERS', observedAt: turn.startMs, names: [turn.name], confidence: 1 },
    {
      type: 'ACTIVE_SPEAKERS',
      observedAt: turn.startMs + 2_000,
      names: [turn.name],
      confidence: 1,
    },
    { type: 'ACTIVE_SPEAKERS', observedAt: turn.endMs, names: [], confidence: 1 },
  ]);
  return { turns, events };
}

describe('ScreenSpeakerAttributionService', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('binds voices from observations and segments, emits the map once, and names new lines', async () => {
    const { service, listener } = setup();
    const start = Date.now() - 60_000;
    const { turns, events } = conversation(start);

    for (const turn of turns.slice(0, 2)) {
      await expect(
        service.noteSegment({
          meetingId: 'm1',
          speaker: turn.speaker,
          startMs: turn.startMs,
          endMs: turn.endMs,
        }),
      ).resolves.toEqual({ observed: false, name: null, override: false });
    }
    await expect(service.ingest('m1', events)).resolves.toBe(events.length);
    for (const turn of turns.slice(2)) {
      await service.noteSegment({
        meetingId: 'm1',
        speaker: turn.speaker,
        startMs: turn.startMs,
        endMs: turn.endMs,
      });
    }
    await jest.advanceTimersByTimeAsync(1_500);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('m1', { 'them-0': 'Alice', 'them-1': 'Bob' });
    await expect(service.getNames('m1')).resolves.toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
    await expect(
      service.noteSegment({
        meetingId: 'm1',
        speaker: 'them-1',
        startMs: turns[5]!.startMs,
        endMs: turns[5]!.startMs + 1_000,
      }),
    ).resolves.toEqual({ observed: true, name: 'Bob', override: false });

    await jest.advanceTimersByTimeAsync(1_500);
    expect(listener).toHaveBeenCalledTimes(1);

    const carolAt = turns[5]!.endMs + 1_000;
    await service.ingest('m1', [
      { type: 'ACTIVE_SPEAKERS', observedAt: carolAt, names: ['Carol'], confidence: 1 },
      { type: 'ACTIVE_SPEAKERS', observedAt: carolAt + 2_000, names: ['Carol'], confidence: 1 },
      { type: 'ACTIVE_SPEAKERS', observedAt: carolAt + 2_500, names: [], confidence: 1 },
    ]);
    await expect(
      service.noteSegment({
        meetingId: 'm1',
        speaker: 'them-0',
        startMs: carolAt,
        endMs: carolAt + 2_500,
      }),
    ).resolves.toEqual({ observed: true, name: 'Carol', override: true });
  });

  it('keeps the timeline bounded and replays idempotent', async () => {
    const { service, sortedSets } = setup();
    const { events } = conversation(Date.now() - 60_000);
    await service.ingest('m1', events);
    await service.ingest('m1', events);
    expect(sortedSets.get(SCREEN_SPEAKER_KEYS.timeline('m1'))).toHaveLength(events.length);
  });

  it('rejects observations outside the accepted time window', async () => {
    const { service } = setup();
    await expect(
      service.ingest('m1', [
        {
          type: 'ACTIVE_SPEAKERS',
          observedAt: Date.now() - 13 * 60 * 60 * 1000,
          names: ['Alice'],
          confidence: 1,
        },
      ]),
    ).rejects.toThrow('outside the accepted time window');
  });

  it('renames remote lines at the end and leaves the microphone and unbound voices alone', async () => {
    const { service } = setup();
    const start = Date.now() - 60_000;
    const { turns, events } = conversation(start);
    await service.ingest('m1', events);
    const chunks: StoredTranscriptChunk[] = [
      ...turns.map((turn) => ({
        text: 'hello',
        speaker: turn.speaker,
        speakerDisplayName: 'Guessed Name',
        startTime: turn.startMs / 1000,
        endTime: turn.endMs / 1000,
        source: 'system' as const,
        timestamp: turn.endMs,
      })),
      {
        text: 'me talking',
        speaker: 'me',
        startTime: start / 1000,
        endTime: start / 1000 + 2,
        source: 'microphone',
        timestamp: start,
      },
      {
        text: 'nobody shown',
        speaker: 'them-7',
        speakerDisplayName: 'Guessed Name',
        startTime: start / 1000 + 120,
        endTime: start / 1000 + 122,
        source: 'system',
        timestamp: start,
      },
    ];

    const named = await service.finalizeChunks('m1', chunks);

    expect(named.map((chunk) => chunk.speakerDisplayName)).toEqual([
      'Alice',
      'Bob',
      'Alice',
      'Bob',
      'Alice',
      'Bob',
      undefined,
      'Guessed Name',
    ]);
  });

  it('never binds the meeting owner shown speaking to a remote voice', async () => {
    const { service, listener } = setup('Bob');
    const { turns, events } = conversation(Date.now() - 60_000);
    await service.ingest('m1', events);
    for (const turn of turns) {
      await service.noteSegment({
        meetingId: 'm1',
        speaker: turn.speaker,
        startMs: turn.startMs,
        endMs: turn.endMs,
      });
    }
    await jest.advanceTimersByTimeAsync(1_500);
    expect(listener).toHaveBeenCalledWith('m1', { 'them-0': 'Alice' });
  });

  it('leaves meetings without desktop observations to the older paths', async () => {
    const { service } = setup();
    const chunks: StoredTranscriptChunk[] = [
      {
        text: 'hi',
        speaker: 'them-0',
        speakerDisplayName: 'Ann',
        startTime: 1,
        endTime: 2,
        source: 'system',
        timestamp: 1,
      },
    ];
    await expect(service.hasObservations('m2')).resolves.toBe(false);
    await expect(service.finalizeChunks('m2', chunks)).resolves.toBe(chunks);
  });
});
