import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { RequestUser } from '../common';
import { PERMISSIONS_KEY, Permission } from '../common/guards/permissions.guard';
import type { AudioController as AudioControllerType } from './audio.controller';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

// oxlint-disable-next-line typescript/no-require-imports -- load after Jest module mocks
const { AudioController } = require('./audio.controller') as {
  AudioController: typeof AudioControllerType;
};

describe('AudioController durable ingest and access', () => {
  const user: RequestUser = {
    id: 'user-1',
    organizationId: 'org-1',
    email: 'user@example.com',
    role: 'member',
    permissions: [Permission.MEETING_VIEW, Permission.MEETING_CREATE, Permission.MEETING_DELETE],
  };
  const payload = {
    sequenceNumber: 1,
    data: Buffer.alloc(16).toString('base64'),
    mimeType: 'audio/x-float32',
    duration: 0.25,
    startTime: 0.25,
    endTime: 0.5,
    source: 'microphone' as const,
    timestamp: 1_700_000_000_000,
    sampleRate: 16_000,
    channels: 1,
    samples: 4,
  };

  let audioService: {
    uploadChunk: jest.Mock;
    claimForRealtime: jest.Mock;
    markRealtimeTranscribed: jest.Mock;
    releaseRealtimeClaim: jest.Mock;
    getChunks: jest.Mock;
    deleteChunks: jest.Mock;
    getCaptureContext: jest.Mock;
  };
  let provider: { isAvailable: jest.Mock; processAudioChunk: jest.Mock };
  let accessService: { isAdminOrOwner: jest.Mock; assertViewerCanAccessMeeting: jest.Mock };
  let controller: AudioControllerType;

  beforeEach(() => {
    audioService = {
      uploadChunk: jest.fn().mockResolvedValue({
        id: 'chunk-1',
        sequenceNumber: 1,
        duration: 0.25,
        created: true,
        meetingStatus: 'IN_PROGRESS',
        status: 'RECEIVED',
      }),
      claimForRealtime: jest.fn().mockResolvedValue(true),
      markRealtimeTranscribed: jest.fn().mockResolvedValue(undefined),
      releaseRealtimeClaim: jest.fn().mockResolvedValue(undefined),
      getChunks: jest.fn().mockResolvedValue([]),
      deleteChunks: jest.fn().mockResolvedValue({ deleted: 1 }),
      getCaptureContext: jest.fn().mockResolvedValue({ captureOccurrenceId: null }),
    };
    provider = {
      isAvailable: jest.fn().mockReturnValue(true),
      processAudioChunk: jest.fn().mockResolvedValue(undefined),
    };
    accessService = {
      isAdminOrOwner: jest.fn().mockReturnValue(false),
      assertViewerCanAccessMeeting: jest.fn().mockResolvedValue({
        kind: 'participant',
        canShare: true,
        canRegenerateSummary: true,
        canDelete: false,
      }),
    };
    controller = new AudioController(
      audioService as never,
      provider as never,
      accessService as never,
      {
        requiresLocalOwnershipForUnmappedDesktopStart: jest.fn().mockResolvedValue(false),
      } as never,
    );
  });

  it('only acknowledges a chunk after the live provider accepts and the lease is completed', async () => {
    await expect(controller.uploadChunk(user, 'meeting-1', payload)).resolves.toMatchObject({
      status: 'TRANSCRIBED',
    });

    expect(provider.processAudioChunk).toHaveBeenCalledTimes(1);
    expect(provider.processAudioChunk).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
    );
    expect(audioService.markRealtimeTranscribed).toHaveBeenCalledWith('meeting-1', 1);
    expect(provider.processAudioChunk.mock.invocationCallOrder[0]).toBeLessThan(
      audioService.markRealtimeTranscribed.mock.invocationCallOrder[0],
    );
  });

  it('normalises Watch μ-law chunks to 16 kHz Float32 before storing and streaming them', async () => {
    const mulaw = {
      ...payload,
      data: Buffer.from([0xff, 0x80, 0x00, 0xff]).toString('base64'),
      mimeType: 'audio/x-mulaw',
      sampleRate: 8_000,
      samples: 4,
    };

    await expect(controller.uploadChunk(user, 'meeting-1', mulaw)).resolves.toMatchObject({
      status: 'TRANSCRIBED',
    });

    const stored = audioService.uploadChunk.mock.calls[0][2];
    expect(stored).toMatchObject({ mimeType: 'audio/x-float32', sampleRate: 16_000, samples: 8 });
    expect(Buffer.from(stored.data, 'base64').length).toBe(8 * 4);
    expect(provider.processAudioChunk).toHaveBeenCalledWith(
      expect.objectContaining({ sampleRate: 16_000, samples: 8, data: stored.data }),
    );
  });

  it('rejects μ-law chunks whose metadata does not match the bytes', async () => {
    await expect(
      controller.uploadChunk(user, 'meeting-1', {
        ...payload,
        data: Buffer.from([0xff, 0xff]).toString('base64'),
        mimeType: 'audio/x-mulaw',
        sampleRate: 8_000,
        samples: 4,
      }),
    ).rejects.toThrow('byte length');
    expect(audioService.uploadChunk).not.toHaveBeenCalled();
  });

  it('releases the claim and returns a retryable failure when the provider rejects audio', async () => {
    provider.processAudioChunk.mockRejectedValue(new Error('provider unavailable'));

    await expect(controller.uploadChunk(user, 'meeting-1', payload)).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(audioService.releaseRealtimeClaim).toHaveBeenCalledWith('meeting-1', 1);
    expect(audioService.markRealtimeTranscribed).not.toHaveBeenCalled();
  });

  it('rejects unowned audio for an enforced desktop capture cohort', async () => {
    const ownership = {
      requiresLocalOwnershipForUnmappedDesktopStart: jest.fn().mockResolvedValue(true),
    };
    controller = new AudioController(
      audioService as never,
      provider as never,
      accessService as never,
      ownership as never,
    );
    const desktopUser: RequestUser = {
      ...user,
      captureProvenance: {
        trusted: true,
        organizationId: 'org-1',
        userId: 'user-1',
        surface: 'DESKTOP',
        clientSessionId: 'capture-session-1',
        installationIdSha256: 'a'.repeat(64),
        membershipId: 'member-1',
        provenanceVersion: 1,
        provenanceExpiresAt: new Date('2026-07-11T11:00:00.000Z'),
        requestId: 'request-1',
      },
    };

    await expect(controller.uploadChunk(desktopUser, 'meeting-1', payload)).rejects.toThrow(
      ForbiddenException,
    );
    expect(audioService.uploadChunk).not.toHaveBeenCalled();
  });

  it('uses meeting ACLs in addition to endpoint permissions', async () => {
    accessService.assertViewerCanAccessMeeting.mockResolvedValue({
      kind: 'shared_direct',
      canShare: false,
      canRegenerateSummary: false,
      canDelete: false,
    });

    await expect(controller.getChunks(user, 'meeting-1')).resolves.toEqual([]);
    await expect(controller.deleteChunks(user, 'meeting-1')).rejects.toThrow(ForbiddenException);
    expect(audioService.deleteChunks).not.toHaveBeenCalled();

    const reflector = new Reflector();
    expect(reflector.get(PERMISSIONS_KEY, controller.getChunks)).toEqual([Permission.MEETING_VIEW]);
    expect(reflector.get(PERMISSIONS_KEY, controller.uploadChunk)).toEqual([
      Permission.MEETING_CREATE,
    ]);
    expect(reflector.get(PERMISSIONS_KEY, controller.deleteChunks)).toEqual([
      Permission.MEETING_DELETE,
    ]);
  });
});
