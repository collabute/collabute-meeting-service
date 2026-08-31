import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { HttpStatus, RequestMethod } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../../common/guards/permissions.guard';
import type { RequestUser } from '../../common';
import { CaptureApiController } from './capture-api.controller';
import type { CaptureApiService } from './capture-api.service';
import {
  BrowserCaptureSchema,
  BrowserSpeakerObservationsSchema,
  CapturePolicyUpdateSchema,
} from './capture-api.schemas';

const user: RequestUser = {
  id: 'user-1',
  organizationId: 'org-1',
  role: 'member',
  permissions: ['meeting_capture:view', 'meeting_capture:use'],
};

describe('CaptureApiController', () => {
  const api = {
    createManual: jest.fn(),
    cancel: jest.fn(),
    retry: jest.fn(),
    rejoin: jest.fn(),
  };
  const speakerAttribution = { ingest: jest.fn() };
  const controller = new CaptureApiController(
    api as unknown as CaptureApiService,
    speakerAttribution as never,
  );

  beforeEach(() => jest.clearAllMocks());

  it('publishes protected manual command route as 202', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CaptureApiController)).toBe('meeting-capture');
    expect(Reflect.getMetadata(PATH_METADATA, CaptureApiController.prototype.createManual)).toBe(
      'manual',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, CaptureApiController.prototype.createManual)).toBe(
      RequestMethod.POST,
    );
    expect(
      Reflect.getMetadata(HTTP_CODE_METADATA, CaptureApiController.prototype.createManual),
    ).toBe(HttpStatus.ACCEPTED);
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, CaptureApiController.prototype.createManual),
    ).toEqual(['meeting_capture:use']);
  });

  it('requires exact idempotency headers for every mutation', async () => {
    await controller.createManual(user, 'manual-request-123', {
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
    });
    await controller.cancel(user, 'session-1', 'cancel-request-123');
    await controller.retry(user, 'session-1', 'retry-request-123');
    await controller.rejoin(user, 'session-1', 'rejoin-request-123');
    expect(api.createManual).toHaveBeenCalledWith(user, 'manual-request-123', expect.any(Object));
    expect(api.cancel).toHaveBeenCalledWith(user, 'session-1', 'cancel-request-123');
    expect(() => controller.cancel(user, 'session-1', ' padded-key ')).toThrow(
      expect.objectContaining({ code: 'CAPTURE_INVALID_REQUEST' }) as unknown as Error,
    );
  });

  it('has no user calendar command handler', () => {
    expect('createCalendar' in controller).toBe(false);
  });

  it('does not accept caller-supplied policy scope', () => {
    expect(
      CapturePolicyUpdateSchema.safeParse({
        scope: 'ORGANIZATION',
        expectedVersion: 1,
        mode: 'DISABLED',
        botDisplayName: 'Collabute Notetaker',
        captureVideo: false,
        retentionHours: 168,
        joinLeadSeconds: 0,
      }).success,
    ).toBe(false);
  });

  it('requires the signed-in Google account on browser capture', () => {
    expect(
      BrowserCaptureSchema.safeParse({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
      }).success,
    ).toBe(false);
    expect(
      BrowserCaptureSchema.safeParse({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'muperdev@gmail.com',
      }).success,
    ).toBe(true);
  });

  it('rejects email-shaped participant labels at the internal service boundary', () => {
    expect(
      BrowserSpeakerObservationsSchema.safeParse({
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        batchId: '5533f4a5-1a8f-4f4a-a4f1-b643ec701269',
        events: [
          {
            eventId: '58f381b4-f0f3-4e14-aa1b-d00a7e2bba89',
            sequence: 1,
            type: 'ACTIVE_SPEAKER_CHANGED',
            observedAt: 1_750_000_000_000,
            displayName: 'Alice @ Example',
          },
        ],
      }).success,
    ).toBe(false);
  });
});
