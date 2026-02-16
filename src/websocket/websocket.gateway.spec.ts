import { AppWebSocketGateway } from './websocket.gateway';

describe('AppWebSocketGateway audio chunk rejections', () => {
  it('rejects chunk with org mismatch and logs structured reason', async () => {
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
      isAvailable: jest.fn().mockReturnValue(true),
      hasCallback: jest.fn().mockReturnValue(false),
      registerCallback: jest.fn(),
      processAudioChunk: jest.fn(),
      closeAllSessions: jest.fn(),
      unregisterCallback: jest.fn(),
    };

    const gateway = new AppWebSocketGateway(
      drizzle as unknown as ConstructorParameters<
        typeof AppWebSocketGateway
      >[0],
      wsService as unknown as ConstructorParameters<
        typeof AppWebSocketGateway
      >[1],
      realtimeTranscription as unknown as ConstructorParameters<
        typeof AppWebSocketGateway
      >[2],
      {} as ConstructorParameters<typeof AppWebSocketGateway>[3],
    );

    const rejectionSpy = jest.spyOn(
      gateway as unknown as {
        logAudioChunkRejection: (...args: unknown[]) => void;
      },
      'logAudioChunkRejection',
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
    expect(rejectionSpy).toHaveBeenCalledWith(
      'org-mismatch',
      expect.objectContaining({
        meetingId: 'meeting-1',
        source: 'system',
        sequenceNumber: 7,
        socketOrgId: 'org-socket',
        meetingOrgId: 'org-meeting',
      }),
    );
  });
});
