import { createHmac } from 'crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppWebSocketGateway as AppWebSocketGatewayType } from './websocket.gateway';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

jest.mock('../meetings/meetings.service', () => ({
  MeetingsService: class {},
}));

// oxlint-disable-next-line typescript/no-require-imports -- load after Jest module mocks
const { AppWebSocketGateway } = require('./websocket.gateway') as {
  AppWebSocketGateway: typeof AppWebSocketGatewayType;
};

const INTERNAL_CONTEXT_HEADER = 'x-collabute-internal-context';
const INTERNAL_SERVICE_KEY = 'test-internal-service-key-32-bytes-minimum';

function signContext(payload: Record<string, unknown>): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', INTERNAL_SERVICE_KEY)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

describe('AppWebSocketGateway audio chunk rejections', () => {
  it('rejects chunk with org mismatch', async () => {
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              id: 'meeting-1',
              organizationId: 'org-meeting',
              status: 'IN_PROGRESS',
              actualStart: new Date(),
            },
          ]),
        }),
      }),
    });

    const drizzle = { db: { select } };
    const wsService = {
      emitRealtimeTranscript: jest.fn(),
      emitAudioChunkReceived: jest.fn(),
    };
    const realtimeTranscription = {
      providerName: 'deepgram',
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn().mockResolvedValue(undefined),
      closeAllSessions: jest.fn().mockResolvedValue(undefined),
      unregisterCallback: jest.fn(),
    };
    const speechInputTranscription = {
      isAvailable: jest.fn().mockReturnValue(true),
      hasSession: jest.fn().mockReturnValue(false),
      startSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn(),
      registerCallback: jest.fn(),
      registerErrorCallback: jest.fn(),
      unregisterCallback: jest.fn(),
      processAudioChunk: jest.fn(),
    };
    const meetingsService = { endMeeting: jest.fn() };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
      wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
      realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
      speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
      meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[6],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[7],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[8],
      { attach: jest.fn(), markOnline: jest.fn(), markOffline: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[9],
      { attach: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[10],
    );

    const client = {
      id: 'socket-1',
      data: {
        authenticated: true,
        userId: 'user-1',
        organizationId: 'org-socket',
      },
      rooms: new Set<string>(),
      join: jest.fn().mockResolvedValue(undefined),
    };

    const result = await gateway.handleAudioChunk(
      client as unknown as Parameters<typeof gateway.handleAudioChunk>[0],
      {
        meetingId: 'meeting-1',
        sequenceNumber: 7,
        source: 'system',
        timestamp: Date.now(),
        duration: 0.5,
        sampleRate: 16000,
        channels: 1,
        samples: 8000,
        data: 'AAAA',
      },
    );

    expect(result).toEqual({ success: false, error: 'Meeting not found' });
    expect(realtimeTranscription.processAudioChunk).not.toHaveBeenCalled();
    expect(wsService.emitAudioChunkReceived).not.toHaveBeenCalled();
  });

  it('finalizes a meeting when the authenticated audio stream ends', async () => {
    const select = jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([
            {
              id: 'meeting-1',
              organizationId: 'org-1',
              status: 'IN_PROGRESS',
              actualStart: new Date(),
            },
          ]),
        }),
      }),
    });

    const drizzle = { db: { select } };
    const wsService = {
      emitRealtimeTranscript: jest.fn(),
      emitAudioChunkReceived: jest.fn(),
    };
    const realtimeTranscription = {
      providerName: 'deepgram',
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn().mockResolvedValue(undefined),
      closeAllSessions: jest.fn().mockResolvedValue(undefined),
      unregisterCallback: jest.fn(),
    };
    const speechInputTranscription = {
      isAvailable: jest.fn().mockReturnValue(true),
      hasSession: jest.fn().mockReturnValue(false),
      startSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn(),
      registerCallback: jest.fn(),
      registerErrorCallback: jest.fn(),
      unregisterCallback: jest.fn(),
      processAudioChunk: jest.fn(),
    };
    const meetingsService = { endMeeting: jest.fn().mockResolvedValue({ id: 'meeting-1' }) };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
      wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
      realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
      speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
      meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[6],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[7],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[8],
      { attach: jest.fn(), markOnline: jest.fn(), markOffline: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[9],
      { attach: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[10],
    );

    const client = {
      id: 'socket-2',
      data: {
        authenticated: true,
        userId: 'user-2',
        organizationId: 'org-1',
      },
      rooms: new Set<string>(),
      join: jest.fn().mockResolvedValue(undefined),
    };

    const result = await gateway.handleAudioEnd(
      client as unknown as Parameters<typeof gateway.handleAudioEnd>[0],
      { meetingId: 'meeting-1' },
    );

    expect(result).toEqual({ success: true });
    expect(realtimeTranscription.closeAllSessions).toHaveBeenCalledWith('meeting-1', 0);
    expect(meetingsService.endMeeting).toHaveBeenCalledWith('meeting-1', 'org-1', {
      source: 'audio_end',
    });
  });

  it('starts and stops a speech input session for an authenticated client', async () => {
    const drizzle = { db: { select: jest.fn() } };
    const wsService = {
      emitRealtimeTranscript: jest.fn(),
      emitAudioChunkReceived: jest.fn(),
      emitSpeechInputStarted: jest.fn(),
      emitSpeechInputStopped: jest.fn(),
      emitSpeechInputTranscript: jest.fn(),
      emitSpeechInputError: jest.fn(),
    };
    const realtimeTranscription = {
      providerName: 'deepgram',
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn().mockResolvedValue(undefined),
      closeAllSessions: jest.fn().mockResolvedValue(undefined),
      unregisterCallback: jest.fn(),
    };
    const speechInputTranscription = {
      isAvailable: jest.fn().mockReturnValue(true),
      hasSession: jest.fn().mockReturnValue(true),
      startSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn(),
      registerCallback: jest.fn(),
      registerErrorCallback: jest.fn(),
      unregisterCallback: jest.fn(),
      processAudioChunk: jest.fn(),
    };
    const meetingsService = { endMeeting: jest.fn() };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
      wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
      realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
      speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[4],
      meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[6],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[7],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[8],
      { attach: jest.fn(), markOnline: jest.fn(), markOffline: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[9],
      { attach: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[10],
    );

    const client = {
      id: 'socket-2',
      data: {
        authenticated: true,
        userId: 'user-2',
        organizationId: 'org-2',
      },
      rooms: new Set<string>(),
      join: jest.fn().mockImplementation(async (room: string) => {
        client.rooms.add(room);
      }),
      leave: jest.fn().mockImplementation(async (room: string) => {
        client.rooms.delete(room);
      }),
    };

    const started = await gateway.handleSpeechInputStart(
      client as unknown as Parameters<typeof gateway.handleSpeechInputStart>[0],
      {},
    );

    expect(started.success).toBe(true);
    expect(started.sessionId).toEqual(expect.any(String));
    expect(client.join).toHaveBeenCalledWith(`speech-input:${started.sessionId as string}`);
    expect(speechInputTranscription.registerCallback).toHaveBeenCalledWith(
      started.sessionId,
      expect.any(Function),
    );
    expect(speechInputTranscription.registerErrorCallback).toHaveBeenCalledWith(
      started.sessionId,
      expect.any(Function),
    );
    expect(speechInputTranscription.startSession).toHaveBeenCalledWith(started.sessionId);
    expect(wsService.emitSpeechInputStarted).toHaveBeenCalledWith(started.sessionId, {
      sessionId: started.sessionId,
    });

    const stopped = await gateway.handleSpeechInputStop(
      client as unknown as Parameters<typeof gateway.handleSpeechInputStop>[0],
      { sessionId: started.sessionId },
    );

    expect(stopped).toEqual({ success: true });
    expect(speechInputTranscription.stopSession).toHaveBeenCalledWith(started.sessionId);
    expect(wsService.emitSpeechInputStopped).toHaveBeenCalledWith(started.sessionId, {
      sessionId: started.sessionId,
    });
    expect(client.leave).toHaveBeenCalledWith(`speech-input:${started.sessionId as string}`);
  });

  it('authenticates proxied clients from signed gateway context', async () => {
    const gateway = createGateway();
    const now = Date.now();
    const client = {
      id: 'socket-context',
      data: {},
      handshake: {
        auth: {},
        headers: {
          [INTERNAL_CONTEXT_HEADER]: signContext({
            userId: 'user-context',
            organizationId: 'org-context',
            iat: now,
            exp: now + 60_000,
          }),
        },
      },
      join: jest.fn().mockResolvedValue(undefined),
    };

    await gateway.handleConnection(
      client as unknown as Parameters<typeof gateway.handleConnection>[0],
    );

    expect(client.data).toEqual({
      authenticated: true,
      userId: 'user-context',
      organizationId: 'org-context',
    });
    expect(client.join).toHaveBeenCalledWith('user:user-context');
    expect(client.join).toHaveBeenCalledWith('org:org-context');
  });

  it('recognizes Flow in Chrome from the signed upgrade path, without user rooms', async () => {
    const browserExtension = {
      attach: jest.fn(),
      markOnline: jest.fn().mockResolvedValue(undefined),
      markOffline: jest.fn().mockResolvedValue(undefined),
    };
    const gateway = createGateway(browserExtension);
    const now = Date.now();
    const client = {
      id: 'socket-extension',
      data: {} as Record<string, unknown>,
      handshake: {
        auth: {},
        headers: {
          [INTERNAL_CONTEXT_HEADER]: signContext({
            version: 2,
            audience: 'meeting',
            method: 'GET',
            // The gateway signs the URL path; the /ws namespace isn't in it.
            path: '/socket.io/',
            userId: 'user-ext',
            organizationId: 'org-ext',
            clientSurface: 'browser-extension',
            browserInstallationId: 'install-1',
            iat: now,
            exp: now + 60_000,
          }),
        },
      },
      join: jest.fn().mockResolvedValue(undefined),
      once: jest.fn(),
    };

    await gateway.handleConnection(
      client as unknown as Parameters<typeof gateway.handleConnection>[0],
    );

    expect(client.data).toEqual(
      expect.objectContaining({ userId: 'user-ext', browserExtension: { installationId: 'install-1' } }),
    );
    expect(client.data.authenticated).toBeUndefined();
    expect(client.join).not.toHaveBeenCalled();
    expect(browserExtension.markOnline).toHaveBeenCalledWith(
      'user-ext',
      'socket-extension',
      'install-1',
      expect.any(Number),
    );
  });

  it('allows direct token authentication only when explicitly enabled outside production', async () => {
    const previous = process.env.ALLOW_INSECURE_WS_DIRECT_AUTH;
    process.env.ALLOW_INSECURE_WS_DIRECT_AUTH = 'true';
    try {
      const gateway = createGateway();
      const token = Buffer.from(
        JSON.stringify({ userId: 'user-direct', organizationId: 'org-direct' }),
      ).toString('base64');
      const client = {
        id: 'socket-direct',
        data: {},
        handshake: {
          auth: { token },
          headers: {},
        },
        join: jest.fn().mockResolvedValue(undefined),
      };

      await gateway.handleConnection(
        client as unknown as Parameters<typeof gateway.handleConnection>[0],
      );

      expect(client.data).toEqual({
        authenticated: true,
        userId: 'user-direct',
        organizationId: 'org-direct',
      });
      expect(client.join).toHaveBeenCalledWith('user:user-direct');
      expect(client.join).toHaveBeenCalledWith('org:org-direct');
    } finally {
      if (previous === undefined) delete process.env.ALLOW_INSECURE_WS_DIRECT_AUTH;
      else process.env.ALLOW_INSECURE_WS_DIRECT_AUTH = previous;
    }
  });

  it('never accepts direct base64 authentication in production', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousDirectAuth = process.env.ALLOW_INSECURE_WS_DIRECT_AUTH;
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_INSECURE_WS_DIRECT_AUTH = 'true';
    try {
      const gateway = createGateway();
      const token = Buffer.from(
        JSON.stringify({ userId: 'user-direct', organizationId: 'org-direct' }),
      ).toString('base64');
      const client = {
        id: 'socket-production-direct',
        data: {},
        handshake: { auth: { token }, headers: {} },
        join: jest.fn().mockResolvedValue(undefined),
      };

      await gateway.handleConnection(
        client as unknown as Parameters<typeof gateway.handleConnection>[0],
      );

      expect(client.data).toEqual({});
      expect(client.join).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
      if (previousDirectAuth === undefined) delete process.env.ALLOW_INSECURE_WS_DIRECT_AUTH;
      else process.env.ALLOW_INSECURE_WS_DIRECT_AUTH = previousDirectAuth;
    }
  });
});

describe('AppWebSocketGateway keep-alive', () => {
  it('pings often enough to survive idle proxy timeouts', () => {
    const source = readFileSync(resolve(__dirname, 'websocket.gateway.ts'), 'utf8');
    expect(source).toContain('pingInterval: 20_000');
    expect(source).toContain('pingTimeout: 45_000');
  });
});

function createGateway(
  browserExtension: Record<string, unknown> = {
    attach: jest.fn(),
    markOnline: jest.fn().mockResolvedValue(undefined),
    markOffline: jest.fn().mockResolvedValue(undefined),
  },
): AppWebSocketGatewayType {
  const drizzle = { db: { select: jest.fn() } };
  const wsService = {
    emitRealtimeTranscript: jest.fn(),
    emitAudioChunkReceived: jest.fn(),
  };
  const realtimeTranscription = {
    providerName: 'deepgram',
    isAvailable: jest.fn().mockReturnValue(true),
    hasCallback: jest.fn().mockReturnValue(false),
    registerCallback: jest.fn(),
    processAudioChunk: jest.fn().mockResolvedValue(undefined),
    closeAllSessions: jest.fn().mockResolvedValue(undefined),
    unregisterCallback: jest.fn(),
  };
  const speechInputTranscription = {
    isAvailable: jest.fn().mockReturnValue(true),
    hasSession: jest.fn().mockReturnValue(false),
    startSession: jest.fn(),
    stopSession: jest.fn(),
    registerCallback: jest.fn(),
    registerErrorCallback: jest.fn(),
    unregisterCallback: jest.fn(),
    processAudioChunk: jest.fn(),
  };
  const configService = {
    get: jest.fn((key: string) =>
      key === 'INTERNAL_SERVICE_KEY' ? INTERNAL_SERVICE_KEY : undefined,
    ),
  };
  const meetingsService = {};

  return new AppWebSocketGateway(
    drizzle as unknown as ConstructorParameters<typeof AppWebSocketGateway>[0],
    wsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[1],
    realtimeTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[2],
    speechInputTranscription as unknown as ConstructorParameters<typeof AppWebSocketGateway>[3],
    configService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[4],
    meetingsService as unknown as ConstructorParameters<typeof AppWebSocketGateway>[5],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[6],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[7],
    {} as ConstructorParameters<typeof AppWebSocketGateway>[8],
    browserExtension as unknown as ConstructorParameters<typeof AppWebSocketGateway>[9],
    { attach: jest.fn() } as unknown as ConstructorParameters<typeof AppWebSocketGateway>[10],
  );
}
