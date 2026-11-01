import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { HttpStatus, RequestMethod } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../common/guards/permissions.guard';
import type { RequestUser } from '../common';
import { BrowserSpeakerAttributionController } from './browser-speaker-attribution.controller';
import { BrowserSpeakerObservationsSchema } from './browser-speaker-attribution.schemas';

const user: RequestUser = {
  id: 'user-1',
  organizationId: 'org-1',
  role: 'member',
  permissions: ['meeting_capture:use'],
};

describe('BrowserSpeakerAttributionController', () => {
  const speakerAttribution = {
    ingest: jest.fn(),
    resolveActiveSession: jest.fn(),
    bindSession: jest.fn(),
  };
  const controller = new BrowserSpeakerAttributionController(speakerAttribution as never);

  beforeEach(() => jest.clearAllMocks());

  it('keeps the existing browser companion speaker routes', () => {
    const proto = BrowserSpeakerAttributionController.prototype;
    expect(Reflect.getMetadata(PATH_METADATA, BrowserSpeakerAttributionController)).toBe(
      'meeting-capture/browser',
    );
    expect(Reflect.getMetadata(PATH_METADATA, proto.ingestBrowserSpeakerObservations)).toBe(
      'speaker-observations',
    );
    expect(Reflect.getMetadata(PATH_METADATA, proto.resolveBrowserSpeakerSession)).toBe(
      'speaker-sessions/resolve',
    );
    expect(Reflect.getMetadata(PATH_METADATA, proto.bindBrowserSpeakerSession)).toBe(
      'speaker-sessions/:sessionId/bind',
    );
    for (const handler of [
      proto.ingestBrowserSpeakerObservations,
      proto.resolveBrowserSpeakerSession,
      proto.bindBrowserSpeakerSession,
    ]) {
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
      expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['meeting_capture:use']);
    }
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto.ingestBrowserSpeakerObservations)).toBe(
      HttpStatus.ACCEPTED,
    );
  });

  it('exposes no notetaker bot handlers', () => {
    for (const handler of ['createManual', 'createBrowser', 'cancel', 'retry', 'rejoin']) {
      expect(handler in controller).toBe(false);
    }
  });

  it('delegates to the speaker attribution service', async () => {
    const input = { meetingUrl: 'https://meet.google.com/abc-defg-hij' };
    await controller.resolveBrowserSpeakerSession(user, input);
    await controller.bindBrowserSpeakerSession(user, 'session-1', { meetingId: 'meeting-1' });
    expect(speakerAttribution.resolveActiveSession).toHaveBeenCalledWith(user, input);
    expect(speakerAttribution.bindSession).toHaveBeenCalledWith(user, 'session-1', {
      meetingId: 'meeting-1',
    });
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
