import type { RedisService } from '../redis';
import type { TranscriptStoreService } from '../transcript-store';
import type { SpeakerNamingService } from './speaker-naming.service';
import {
  LIVE_NAMING_FIRST_DELAY_MS,
  LIVE_NAMING_INTERVAL_MS,
  LIVE_NAMING_MAX_RUNS,
  LiveSpeakerNamingService,
} from './live-speaker-naming.service';

function setup() {
  const hash = new Map<string, string>();
  const redis = {
    isAvailable: () => true,
    hgetall: jest.fn(async () => Object.fromEntries(hash)),
    evalScript: jest.fn(async (_script: string, _keys: string[], [field, value]: string[]) => {
      if (hash.has(field!)) return 0;
      hash.set(field!, value!);
      return 1;
    }),
    expire: jest.fn(async () => undefined),
  } as unknown as RedisService;
  const store = {
    getStructuredChunks: jest.fn(async () => [
      { text: "Hi, I'm Sara", speaker: 'them-0', startTime: 1, endTime: 2, timestamp: 0 },
      { text: 'Hello', speaker: 'them-1', startTime: 3, endTime: 4, timestamp: 0 },
    ]),
  } as unknown as TranscriptStoreService;
  const naming = {
    nameSpeakers: jest.fn(async (): Promise<Map<string, string>> => new Map()),
  } as unknown as SpeakerNamingService;
  const service = new LiveSpeakerNamingService(naming, store, redis);
  return { service, naming, hash, store };
}

async function advance(ms: number) {
  await jest.advanceTimersByTimeAsync(ms);
}

describe('LiveSpeakerNamingService', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('waits before its first run, then emits the full map of names', async () => {
    const { service, naming } = setup();
    (naming.nameSpeakers as jest.Mock).mockResolvedValueOnce(new Map([['them-0', 'Sara']]));
    const emit = jest.fn();

    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_FIRST_DELAY_MS - 1);
    expect(naming.nameSpeakers).not.toHaveBeenCalled();

    await advance(1);
    expect(naming.nameSpeakers).toHaveBeenCalledWith('m1', 'org1', expect.any(Array));
    expect(emit).toHaveBeenCalledWith({ 'them-0': 'Sara' });
    await expect(service.getNames('m1')).resolves.toEqual({ 'them-0': 'Sara' });
  });

  it('runs at most once per interval and only after new text', async () => {
    const { service, naming } = setup();
    const emit = jest.fn();
    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_FIRST_DELAY_MS);
    expect(naming.nameSpeakers).toHaveBeenCalledTimes(1);

    // No new text: nothing more runs.
    await advance(LIVE_NAMING_INTERVAL_MS * 3);
    expect(naming.nameSpeakers).toHaveBeenCalledTimes(1);

    // Lots of new text right after a run still waits for the interval.
    service.noteRoomVoice('m1', 'org1', emit);
    service.noteRoomVoice('m1', 'org1', emit);
    expect(naming.nameSpeakers).toHaveBeenCalledTimes(1);
    await advance(LIVE_NAMING_INTERVAL_MS);
    expect(naming.nameSpeakers).toHaveBeenCalledTimes(2);
  });

  it('keeps the first name a voice gets and passes known names to the naming step', async () => {
    const { service, naming, hash } = setup();
    hash.set('them-0', 'Sara');
    (naming.nameSpeakers as jest.Mock).mockResolvedValueOnce(
      new Map([
        ['them-0', 'Someone Else'],
        ['them-1', 'Omid'],
      ]),
    );
    const emit = jest.fn();

    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_FIRST_DELAY_MS);

    const chunks = (naming.nameSpeakers as jest.Mock).mock.calls[0][2];
    expect(chunks[0].speakerDisplayName).toBe('Sara');
    expect(emit).toHaveBeenCalledWith({ 'them-0': 'Sara', 'them-1': 'Omid' });
    expect(hash.get('them-0')).toBe('Sara');
  });

  it('keeps the name another instance stored first', async () => {
    const { service, naming, hash } = setup();
    (naming.nameSpeakers as jest.Mock).mockImplementationOnce(async () => {
      hash.set('them-1', 'Omid'); // another instance wins the race
      return new Map([['them-1', 'Someone Else']]);
    });
    const emit = jest.fn();
    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_FIRST_DELAY_MS);
    expect(hash.get('them-1')).toBe('Omid');
    expect(emit).toHaveBeenCalledWith({ 'them-1': 'Omid' });
  });

  it('does not emit when nothing new was named', async () => {
    const { service } = setup();
    const emit = jest.fn();
    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_FIRST_DELAY_MS);
    expect(emit).not.toHaveBeenCalled();
  });

  it('stops after the per-meeting cap', async () => {
    const { service, naming } = setup();
    const emit = jest.fn();
    for (let i = 0; i < LIVE_NAMING_MAX_RUNS + 5; i++) {
      service.noteRoomVoice('m1', 'org1', emit);
      await advance(LIVE_NAMING_INTERVAL_MS);
    }
    expect(naming.nameSpeakers).toHaveBeenCalledTimes(LIVE_NAMING_MAX_RUNS);
  });

  it('survives a naming failure and tries again on new text', async () => {
    const { service, naming } = setup();
    (naming.nameSpeakers as jest.Mock).mockRejectedValueOnce(new Error('timeout'));
    const emit = jest.fn();
    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_FIRST_DELAY_MS);
    service.noteRoomVoice('m1', 'org1', emit);
    await advance(LIVE_NAMING_INTERVAL_MS);
    expect(naming.nameSpeakers).toHaveBeenCalledTimes(2);
  });
});
