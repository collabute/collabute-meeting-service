import type { RequestUser } from '../common';
import type { BrowserSpeakerObservationsInput } from './browser-speaker-attribution.schemas';
import type {
  BrowserSpeakerSessionBindInput,
  BrowserSpeakerSessionResolveInput,
} from './browser-speaker-attribution.schemas';

export const BROWSER_SPEAKER_ATTRIBUTION = Symbol('BROWSER_SPEAKER_ATTRIBUTION');

export interface LiveSpeakerName {
  name: string;
  /** The name comes from the segment's own screen evidence, not its voice's binding. */
  override: boolean;
}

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
  /** Names a final segment heard live, and records it as evidence for the meeting's voices. */
  resolveLiveSpeakerName(input: {
    meetingId: string;
    startTime: number;
    endTime: number;
    source: 'system' | 'microphone';
    speaker: string;
  }): Promise<LiveSpeakerName | null>;
  reconcileMeeting(meetingId: string): Promise<number>;
}
