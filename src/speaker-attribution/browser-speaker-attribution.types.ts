import type { RequestUser } from '../common';
import type { BrowserSpeakerObservationsInput } from './browser-speaker-attribution.schemas';
import type {
  BrowserSpeakerSessionBindInput,
  BrowserSpeakerSessionResolveInput,
} from './browser-speaker-attribution.schemas';

export const BROWSER_SPEAKER_ATTRIBUTION = Symbol('BROWSER_SPEAKER_ATTRIBUTION');

export interface BrowserSpeakerAttribution {
  ingest(user: RequestUser, input: BrowserSpeakerObservationsInput): Promise<unknown>;
  resolveActiveSession(
    user: RequestUser,
    input: BrowserSpeakerSessionResolveInput,
  ): Promise<unknown>;
  bindSession(
    user: RequestUser,
    sessionId: string,
    input: BrowserSpeakerSessionBindInput,
  ): Promise<unknown>;
  resolveDisplayName(input: {
    meetingId: string;
    startTime: number;
    endTime: number;
    source: 'system' | 'microphone';
    providerDisplayName?: string | null;
  }): Promise<string | null>;
  reconcileMeeting(meetingId: string): Promise<number>;
}
