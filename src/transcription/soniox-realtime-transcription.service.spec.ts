import WebSocket from 'ws';
import type { AudioChunkPayload } from './transcription.types';
import {
  buildSonioxSessionConfig,
  decodeFloat32AudioChunk,
  isRetryableSonioxError,
  SonioxRealtimeTranscriptionService,
} from './soniox-realtime-transcription.service';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

function audioChunk(overrides: Partial<AudioChunkPayload> = {}): AudioChunkPayload {
  const samples = new Float32Array([-1, 0, 1]);
  return {
    meetingId: 'meeting-1',
    organizationId: 'org-1',
    captureGeneration: 2,
    sequenceNumber: 1,
    source: 'system',
    timestamp: 1_000,
    duration: samples.length / 16_000,
    sampleRate: 16_000,
    channels: 1,
    samples: samples.length,
    data: Buffer.from(samples.buffer).toString('base64'),
    transcriptionLanguageHints: ['fa', 'en'],
    ...overrides,
  };
}

function createDrizzleMock() {
  let selectCount = 0;
  return {
    db: {
      select: jest.fn(() => {
        selectCount += 1;
        if (selectCount % 2 === 1) {
          return {
            from: jest.fn().mockReturnValue({
              leftJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                  limit: jest.fn().mockResolvedValue([
                    {
                      title: 'Quarterly planning https://private.example',
                      organizationName: 'Collabute',
                    },
                  ]),
                }),
              }),
            }),
          };
        }
        return {
          from: jest.fn().mockReturnValue({
            where: jest
              .fn()
              .mockResolvedValue([
                { displayName: 'Behrooz' },
                { displayName: 'person@example.com' },
                { displayName: 'Behrooz' },
              ]),
          }),
        };
      }),
    },
  };
}

async function waitFor(assertion: () => void, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

async function startServer(
  onConnection: (socket: WebSocket, connectionNumber: number) => void,
): Promise<{
  server: WebSocket.WebSocketServer;
  url: string;
  sockets: Set<WebSocket>;
}> {
  const server = new WebSocket.WebSocketServer({ port: 0 });
  const sockets = new Set<WebSocket>();
  let connectionNumber = 0;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    connectionNumber += 1;
    onConnection(socket, connectionNumber);
  });
  await new Promise<void>((resolve) => {
    server.on('listening', resolve);
  });
  const address = server.address() as { port: number };
  return { server, url: `ws://127.0.0.1:${address.port}`, sockets };
}

function createService(url: string, roomAudio?: unknown) {
  let roomSpeakers = 0;
  const transcriptStore = {
    appendChunk: jest.fn().mockResolvedValue(undefined),
    nextRoomSpeakerIndex: jest.fn(async (): Promise<number | null> => roomSpeakers++),
  };
  const analytics = {
    isEnabled: jest.fn().mockReturnValue(false),
    captureEvent: jest.fn(),
  };
  const posthogLogs = {
    info: jest.fn(),
    error: jest.fn(),
  };
  const values: Record<string, unknown> = {
    SONIOX_API_KEY: 'soniox-test-key',
    SONIOX_STT_MODEL: 'stt-rt-v5',
    SONIOX_STT_WEBSOCKET_URL: url,
  };
  const service = new SonioxRealtimeTranscriptionService(
    { get: jest.fn((key: string) => values[key]) } as never,
    transcriptStore as never,
    createDrizzleMock() as never,
    analytics as never,
    posthogLogs as never,
    undefined,
    roomAudio as never,
  );
  return { service, transcriptStore, posthogLogs };
}

async function stopServer(
  server: WebSocket.WebSocketServer,
  sockets: Set<WebSocket>,
): Promise<void> {
  for (const socket of sockets) socket.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('Soniox audio and configuration', () => {
  it('converts unchanged desktop Float32 audio to little-endian PCM16', () => {
    const pcm = decodeFloat32AudioChunk(audioChunk());

    expect([...pcm]).toEqual([1, 128, 0, 0, 255, 127]);
  });

  it('rejects malformed Float32 payloads and de-duplicates language hints', () => {
    expect(() => decodeFloat32AudioChunk(audioChunk({ samples: 4 }))).toThrow(
      'Float32 audio byte length mismatch',
    );
    expect(
      buildSonioxSessionConfig({
        apiKey: 'key',
        model: 'stt-rt-v5',
        sampleRate: 16_000,
        channels: 1,
        languageHints: ['fa', 'en', 'fa'],
        clientReferenceId: 'reference',
      }),
    ).toEqual(
      expect.objectContaining({
        audio_format: 'pcm_s16le',
        language_hints: ['fa', 'en'],
        language_hints_strict: false,
        enable_language_identification: true,
        enable_speaker_diarization: true,
        enable_endpoint_detection: true,
      }),
    );
  });

  it('retries only transient Soniox error classes', () => {
    expect(isRetryableSonioxError({ error_code: 429 })).toBe(true);
    expect(isRetryableSonioxError({ error_code: 500 })).toBe(true);
    expect(isRetryableSonioxError({ error_code: 503 })).toBe(true);
    expect(isRetryableSonioxError({ error_type: 'request_timeout' })).toBe(true);
    expect(isRetryableSonioxError({ error_type: 'max_duration_reached' })).toBe(true);
    expect(isRetryableSonioxError({ error_type: 'unauthenticated' })).toBe(false);
    expect(isRetryableSonioxError({ error_type: 'invalid_request' })).toBe(false);
    expect(isRetryableSonioxError({ error_type: 'organization_balance_exhausted' })).toBe(false);
    expect(isRetryableSonioxError({ error_type: 'project_monthly_budget_exhausted' })).toBe(false);
  });
});

describe('SonioxRealtimeTranscriptionService WebSocket protocol', () => {
  it('sends config before binary audio and normalizes final speaker turns', async () => {
    const received: Array<{ binary: boolean; value: Buffer | Record<string, unknown> | string }> =
      [];
    const fixture = await startServer((socket) => {
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text.length === 0) {
            received.push({ binary: false, value: '' });
            socket.send(JSON.stringify({ finished: true }));
            return;
          }
          const value = JSON.parse(text) as Record<string, unknown>;
          received.push({ binary: false, value });
          if (value.type === 'finalize') {
            socket.send(
              JSON.stringify({
                tokens: [{ text: '<fin>', is_final: true }],
              }),
            );
          }
          return;
        }

        const audio = Buffer.from(data as Buffer);
        received.push({ binary: true, value: audio });
        if (audio.length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        socket.send(
          JSON.stringify({
            final_audio_proc_ms: 320,
            total_audio_proc_ms: 320,
            tokens: [
              { text: 'draft', is_final: false, speaker: 'speaker-a' },
              {
                text: ' Hello',
                start_ms: 0,
                end_ms: 100,
                confidence: 0.8,
                is_final: true,
                speaker: 'speaker-a',
                language: 'en',
              },
              {
                text: ' Hello',
                start_ms: 0,
                end_ms: 100,
                confidence: 0.8,
                is_final: true,
                speaker: 'speaker-a',
                language: 'en',
              },
              {
                text: ',',
                start_ms: 100,
                end_ms: 110,
                confidence: 0.9,
                is_final: true,
                speaker: 'speaker-a',
                language: 'en',
              },
              {
                text: ' دنیا',
                start_ms: 110,
                end_ms: 300,
                confidence: 0.95,
                is_final: true,
                speaker: 'speaker-b',
                language: 'fa',
              },
              {
                text: '!',
                start_ms: 300,
                end_ms: 320,
                confidence: 0.85,
                is_final: true,
                speaker: 'speaker-b',
                language: 'fa',
              },
              { text: '<end>', is_final: true },
            ],
          }),
        );
      });
    });
    const { service, transcriptStore } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);

    try {
      await service.processAudioChunk(audioChunk());
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(3));
      // The tentative token is shown live after the settled lines, never stored.
      expect(callback).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ text: 'draft', isFinal: false, speaker: 'them-0' }),
      );
      expect(transcriptStore.appendChunk).toHaveBeenCalledTimes(2);

      const config = received[0]?.value as Record<string, unknown>;
      expect(received[0]?.binary).toBe(false);
      expect(config).toEqual(
        expect.objectContaining({
          api_key: 'soniox-test-key',
          model: 'stt-rt-v5',
          audio_format: 'pcm_s16le',
          sample_rate: 16_000,
          num_channels: 1,
          language_hints: ['fa', 'en'],
          language_hints_strict: false,
          enable_language_identification: true,
          enable_speaker_diarization: true,
          enable_endpoint_detection: true,
        }),
      );
      expect(config).not.toHaveProperty('translation');
      expect(JSON.stringify(config.context)).not.toContain('https://');
      expect(JSON.stringify(config.context)).not.toContain('@');
      expect(received[1]).toEqual({
        binary: true,
        value: Buffer.from([1, 128, 0, 0, 255, 127]),
      });
      expect(callback).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          text: 'Hello,',
          speaker: 'them-0',
          startTime: 1,
          endTime: 1.11,
        }),
      );
      expect(callback.mock.calls[0]?.[0].confidence).toBeCloseTo(0.85);
      expect(callback).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          text: 'دنیا!',
          speaker: 'them-1',
          startTime: 1.11,
          endTime: 1.32,
        }),
      );
      expect(callback.mock.calls[1]?.[0].confidence).toBeCloseTo(0.9);
      expect(transcriptStore.appendChunk).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          text: 'Hello,',
          provider: 'soniox',
          model: 'stt-rt-v5',
          providerModel: 'soniox-stt-rt-v5',
          language: 'en',
        }),
      );
      expect(transcriptStore.appendChunk).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          text: 'دنیا!',
          providerModel: 'soniox-stt-rt-v5',
          language: 'fa',
        }),
      );
      await expect(
        service.processAudioChunk(
          audioChunk({
            sequenceNumber: 2,
            channels: 2,
            samples: 1,
          }),
        ),
      ).rejects.toThrow('Soniox audio format changed mid-session');

      const session = [
        ...(
          service as unknown as { sessions: Map<string, { lastActivityAt: number }> }
        ).sessions.values(),
      ][0];
      if (!session) throw new Error('Expected an active Soniox session');
      session.lastActivityAt = Date.now() - 11_000;
      (service as unknown as { maintainSessions: () => void }).maintainSessions();
      await waitFor(() =>
        expect(received).toContainEqual({
          binary: false,
          value: { type: 'keepalive' },
        }),
      );

      await service.closeAllSessions('meeting-1', 2);
      expect(received.at(-2)).toEqual({
        binary: false,
        value: { type: 'finalize' },
      });
      expect(received.at(-1)).toEqual({
        binary: false,
        value: '',
      });
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('reconnects within Soniox, replays unacknowledged audio, and suppresses duplicates', async () => {
    let connectionCount = 0;
    const binaryFramesByConnection = new Map<number, number>();
    const fixture = await startServer((socket, connectionNumber) => {
      connectionCount = connectionNumber;
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text.length === 0) {
            socket.send(JSON.stringify({ finished: true }));
            return;
          }
          const value = JSON.parse(text) as { type?: string };
          if (value.type === 'finalize') {
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          }
          return;
        }
        const audio = Buffer.from(data as Buffer);
        if (audio.length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        binaryFramesByConnection.set(
          connectionNumber,
          (binaryFramesByConnection.get(connectionNumber) ?? 0) + 1,
        );
        socket.send(
          JSON.stringify({
            tokens: [
              {
                text: ' recovered',
                start_ms: 0,
                end_ms: 100,
                confidence: 0.9,
                is_final: true,
                speaker: 'speaker-a',
                language: 'en',
              },
              { text: '<end>', is_final: true },
            ],
          }),
        );
        if (connectionNumber === 1) socket.close();
      });
    });
    const { service, transcriptStore } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);

    try {
      await service.processAudioChunk(audioChunk());
      await waitFor(() => expect(connectionCount).toBe(2));
      await waitFor(() => expect(binaryFramesByConnection.get(2)).toBe(1));
      await waitFor(() => expect(transcriptStore.appendChunk).toHaveBeenCalledTimes(1));

      expect(callback).toHaveBeenCalledTimes(1);
      expect(binaryFramesByConnection.get(1)).toBe(1);
      expect(binaryFramesByConnection.get(2)).toBe(1);
      await service.closeAllSessions('meeting-1', 2);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('uses separate standard system and microphone streams with desktop-compatible labels', async () => {
    let connectionCount = 0;
    const fixture = await startServer((socket, connectionNumber) => {
      connectionCount = connectionNumber;
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text.length === 0) {
            socket.send(JSON.stringify({ finished: true }));
            return;
          }
          const value = JSON.parse(text) as { type?: string };
          if (value.type === 'finalize') {
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          }
          return;
        }
        const audio = Buffer.from(data as Buffer);
        if (audio.length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        socket.send(
          JSON.stringify({
            tokens: [
              {
                text: ' hello',
                start_ms: 0,
                end_ms: 100,
                confidence: 0.9,
                is_final: true,
                speaker: 'speaker-a',
                language: 'en',
              },
              { text: '<end>', is_final: true },
            ],
          }),
        );
      });
    });
    const { service } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);

    try {
      await Promise.all([
        service.processAudioChunk(audioChunk({ source: 'system' })),
        service.processAudioChunk(audioChunk({ source: 'microphone' })),
      ]);
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(2));

      expect(connectionCount).toBe(2);
      expect(callback.mock.calls.map((call) => call[0].speaker)).toEqual(
        expect.arrayContaining(['them-0', 'me']),
      );
      await service.closeAllSessions('meeting-1', 2);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('keeps meeting-room microphone diarization stable beyond fifteen speakers', async () => {
    let connectionCount = 0;
    const fixture = await startServer((socket, connectionNumber) => {
      connectionCount = connectionNumber;
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text.length === 0) {
            socket.send(JSON.stringify({ finished: true }));
            return;
          }
          const value = JSON.parse(text) as { type?: string };
          if (value.type === 'finalize') {
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          }
          return;
        }
        const audio = Buffer.from(data as Buffer);
        if (audio.length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        const tokens = Array.from({ length: 17 }, (_, index) => ({
          text: ` speaker-${index}`,
          start_ms: index * 100,
          end_ms: (index + 1) * 100,
          confidence: 0.9,
          is_final: true,
          speaker: `raw-${index}`,
          language: index % 2 === 0 ? 'fa' : 'en',
        }));
        socket.send(
          JSON.stringify({
            tokens: [
              ...tokens,
              {
                text: ' unlabeled',
                start_ms: 1_700,
                end_ms: 1_800,
                confidence: 0.8,
                is_final: true,
                language: 'en',
              },
              { text: '<end>', is_final: true },
            ],
          }),
        );
      });
    });
    const { service } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);
    service.setMeetingMode('meeting-1', 'MEETING_ROOM', 2);

    try {
      await service.processAudioChunk(audioChunk({ source: 'system' }));
      expect(connectionCount).toBe(0);
      await service.processAudioChunk(audioChunk({ source: 'microphone' }));
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(18));

      expect(callback.mock.calls[0]?.[0].speaker).toBe('them-0');
      expect(callback.mock.calls[15]?.[0].speaker).toBe('them-15');
      expect(callback.mock.calls[16]?.[0].speaker).toBe('them-16');
      expect(callback.mock.calls[17]?.[0].speaker).toBe('room');
      await service.closeAllSessions('meeting-1', 2);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('emits live finals but respects the ownership-generation persistence fence', async () => {
    const fixture = await startServer((socket) => {
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text.length === 0) {
            socket.send(JSON.stringify({ finished: true }));
            return;
          }
          const value = JSON.parse(text) as { type?: string };
          if (value.type === 'finalize') {
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          }
          return;
        }
        const audio = Buffer.from(data as Buffer);
        if (audio.length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        socket.send(
          JSON.stringify({
            tokens: [
              {
                text: ' fenced',
                start_ms: 0,
                end_ms: 100,
                confidence: 0.9,
                is_final: true,
                speaker: 'speaker-a',
                language: 'en',
              },
              { text: '<end>', is_final: true },
            ],
          }),
        );
      });
    });
    const { service, transcriptStore } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => false);

    try {
      await service.processAudioChunk(audioChunk());
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
      await service.closeAllSessions('meeting-1', 2);

      expect(transcriptStore.appendChunk).not.toHaveBeenCalled();
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('rotates a source session before the five-hour provider limit', async () => {
    let connectionCount = 0;
    const fixture = await startServer((socket, connectionNumber) => {
      connectionCount = connectionNumber;
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text.length === 0) {
            socket.send(JSON.stringify({ finished: true }));
            return;
          }
          const value = JSON.parse(text) as { type?: string };
          if (value.type === 'finalize') {
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          }
          return;
        }
        if (Buffer.from(data as Buffer).length === 0) {
          socket.send(JSON.stringify({ finished: true }));
        }
      });
    });
    const { service } = createService(fixture.url);
    service.registerCallback('meeting-1', jest.fn(), 2, async () => true);

    try {
      await service.processAudioChunk(audioChunk({ sequenceNumber: 1 }));
      const session = [
        ...(
          service as unknown as {
            sessions: Map<string, { openedAt: number }>;
          }
        ).sessions.values(),
      ][0];
      if (!session) throw new Error('Expected an active Soniox session');
      session.openedAt = Date.now() - (4 * 60 * 60_000 + 56 * 60_000);

      await service.processAudioChunk(audioChunk({ sequenceNumber: 2, timestamp: 1_001 }));

      expect(connectionCount).toBe(2);
      await service.closeAllSessions('meeting-1', 2);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });
});

describe('SonioxRealtimeTranscriptionService meeting-room voice numbers', () => {
  /** Replies to the first audio frame with `segments`, each a run of final tokens ended by <end>. */
  async function startRoomServer(segments: Array<Array<{ text: string; speaker?: string }>>) {
    return startServer((socket) => {
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text === '') socket.send(JSON.stringify({ finished: true }));
          else if (text.includes('finalize'))
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          return;
        }
        if ((data as Buffer).length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        let ms = 0;
        for (const tokens of segments.splice(0)) {
          const finals = tokens.map((token) => {
            ms += 100;
            return { ...token, start_ms: ms - 100, end_ms: ms, is_final: true };
          });
          socket.send(JSON.stringify({ tokens: [...finals, { text: '<end>', is_final: true }] }));
        }
      });
    });
  }

  it('numbers room voices from the shared counter and keeps results in order', async () => {
    const fixture = await startRoomServer([
      [{ text: ' one', speaker: '1' }],
      [{ text: ' two', speaker: '2' }],
      [
        { text: ' three', speaker: '1' },
        { text: ' more', speaker: '1' },
      ],
    ]);
    const { service, transcriptStore } = createService(fixture.url);
    // Another instance already numbered voices 0-4 in this meeting, and the
    // first lookup is slow: later segments must still wait their turn.
    let next = 5;
    transcriptStore.nextRoomSpeakerIndex.mockImplementation(async () => {
      const index = next++;
      if (index === 5) await new Promise((resolve) => setTimeout(resolve, 50));
      return index;
    });
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);
    service.setMeetingMode('meeting-1', 'MEETING_ROOM', 2);

    try {
      await service.processAudioChunk(audioChunk({ source: 'microphone' }));
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(3));
      expect(callback.mock.calls.map(([payload]) => [payload.text, payload.speaker])).toEqual([
        ['one', 'them-5'],
        ['two', 'them-6'],
        ['three more', 'them-5'],
      ]);
      expect(transcriptStore.nextRoomSpeakerIndex).toHaveBeenCalledTimes(2);
      expect(transcriptStore.nextRoomSpeakerIndex).toHaveBeenCalledWith('meeting-1');
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('leaves a room voice unlabeled while the shared counter cannot answer', async () => {
    const fixture = await startRoomServer([
      [{ text: ' one', speaker: '1' }],
      [{ text: ' two', speaker: '1' }],
    ]);
    const { service, transcriptStore } = createService(fixture.url);
    transcriptStore.nextRoomSpeakerIndex
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => 3);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);
    service.setMeetingMode('meeting-1', 'MEETING_ROOM', 2);

    try {
      await service.processAudioChunk(audioChunk({ source: 'microphone' }));
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(2));
      expect(callback.mock.calls.map(([payload]) => payload.speaker)).toEqual(['room', 'them-3']);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('keeps numbering other voices locally', async () => {
    const fixture = await startRoomServer([[{ text: ' hi', speaker: '1' }]]);
    const { service, transcriptStore } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);

    try {
      await service.processAudioChunk(audioChunk({ source: 'system' }));
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
      expect(callback.mock.calls[0]?.[0].speaker).toBe('them-0');
      expect(transcriptStore.nextRoomSpeakerIndex).not.toHaveBeenCalled();
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });
});

describe('SonioxRealtimeTranscriptionService interim lines', () => {
  it('shows words as they come on one line, and the settled segment replaces it', async () => {
    const responses = [
      [{ text: ' Hel', is_final: false, start_ms: 0, end_ms: 50 }],
      [
        { text: ' Hello', is_final: true, start_ms: 0, end_ms: 100 },
        { text: ' wor', is_final: false, start_ms: 100, end_ms: 150 },
      ],
      [
        { text: ' world', is_final: true, start_ms: 100, end_ms: 200 },
        { text: '<end>', is_final: true },
      ],
      [{ text: ' um', is_final: false, start_ms: 300, end_ms: 350 }],
      [{ text: '<end>', is_final: true }],
    ];
    const fixture = await startServer((socket) => {
      socket.on('message', (data, isBinary) => {
        if (!isBinary) {
          const text = data.toString();
          if (text === '') socket.send(JSON.stringify({ finished: true }));
          else if (text.includes('finalize'))
            socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
          return;
        }
        if ((data as Buffer).length === 0) {
          socket.send(JSON.stringify({ finished: true }));
          return;
        }
        for (const tokens of responses.splice(0)) socket.send(JSON.stringify({ tokens }));
      });
    });
    const { service, transcriptStore } = createService(fixture.url);
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback, 2, async () => true);
    try {
      await service.processAudioChunk(audioChunk());
      await waitFor(() => expect(callback).toHaveBeenCalledTimes(5));
      const sent = callback.mock.calls.map(([payload]) => payload);
      expect(sent.map((p) => [p.text, p.isFinal])).toEqual([
        ['Hel', false],
        ['Hello wor', false],
        ['Hello world', true],
        ['um', false],
        ['', true],
      ]);
      expect(new Set(sent.slice(0, 3).map((p) => p.id)).size).toBe(1);
      expect(sent[4].id).toBe(sent[3].id);
      expect(transcriptStore.appendChunk).toHaveBeenCalledTimes(1);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });
});

describe('SonioxRealtimeTranscriptionService meeting-room audio', () => {
  async function startQuietServer() {
    return startServer((socket) => {
      socket.on('message', (data, isBinary) => {
        if (isBinary && (data as Buffer).length > 0) return;
        const text = data.toString();
        if (text === '') socket.send(JSON.stringify({ finished: true }));
        else if (text.includes('finalize'))
          socket.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
      });
    });
  }

  function recorder() {
    return {
      isEnabled: jest.fn().mockReturnValue(true),
      append: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
    };
  }

  it('keeps room mic audio on the transcript timeline and flushes it on close', async () => {
    const fixture = await startQuietServer();
    const roomAudio = recorder();
    const { service } = createService(fixture.url, roomAudio);
    service.registerCallback('meeting-1', jest.fn(), 2, async () => true);
    service.setMeetingMode('meeting-1', 'MEETING_ROOM', 2);

    try {
      await service.processAudioChunk(audioChunk({ source: 'microphone', timestamp: 5_000 }));
      await service.processAudioChunk(audioChunk({ source: 'microphone', timestamp: 9_999 }));

      const pcm = decodeFloat32AudioChunk(audioChunk());
      expect(roomAudio.append).toHaveBeenCalledTimes(2);
      expect(roomAudio.append).toHaveBeenNthCalledWith(1, 'meeting-1', 5_000, pcm);
      expect(roomAudio.append).toHaveBeenNthCalledWith(
        2,
        'meeting-1',
        5_000 + (3 / 16_000) * 1000,
        pcm,
      );

      await service.closeAllSessions('meeting-1', 2);
      expect(roomAudio.flush).toHaveBeenCalledWith('meeting-1');
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });

  it('keeps no audio outside meeting-room mic capture', async () => {
    const fixture = await startQuietServer();
    const roomAudio = recorder();
    const { service } = createService(fixture.url, roomAudio);
    service.registerCallback('meeting-1', jest.fn(), 2, async () => true);

    try {
      await service.processAudioChunk(audioChunk({ source: 'microphone' }));
      service.setMeetingMode('meeting-1', 'MEETING_ROOM', 2);
      await service.processAudioChunk(audioChunk({ source: 'system' }));
      roomAudio.isEnabled.mockReturnValue(false);
      await service.processAudioChunk(audioChunk({ source: 'microphone' }));

      expect(roomAudio.append).not.toHaveBeenCalled();
      await service.closeAllSessions('meeting-1', 2);
    } finally {
      await service.onModuleDestroy();
      await stopServer(fixture.server, fixture.sockets);
    }
  });
});
