jest.mock('drizzle-orm', () => ({
  and: jest.fn(() => 'fenced-condition'),
  eq: jest.fn(() => 'equal-condition'),
}));

jest.mock('../database', () => ({
  DrizzleService: class {},
  meetingCaptureSessions: {
    id: 'session-id',
    organizationId: 'session-organization-id',
    meetingId: 'session-meeting-id',
  },
  meetingCaptureTranscriptRevisions: {
    id: 'revision-id',
    organizationId: 'revision-organization-id',
    sessionId: 'revision-session-id',
    status: 'revision-status',
  },
  transcriptions: {
    id: 'transcription-id',
    meetingId: 'transcription-meeting-id',
    organizationId: 'transcription-organization-id',
    fullText: 'transcription-full-text',
    language: 'transcription-language',
    confidence: 'transcription-confidence',
    wordCount: 'transcription-word-count',
    durationSeconds: 'transcription-duration',
    captureSessionId: 'transcription-session-id',
    captureTranscriptRevisionId: 'transcription-revision-id',
    source: 'transcription-source',
    captureRevisionLinkState: 'transcription-revision-link-state',
    isCanonical: 'transcription-is-canonical',
  },
}));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  findCanonicalReindexTranscription,
  resolveMeetingProcessingTranscription,
} from './meeting-processing-reindex';

function drizzleWithResult(result: object | null) {
  const limit = jest.fn().mockResolvedValue(result ? [result] : []);
  const where = jest.fn(() => ({ limit }));
  const secondInnerJoin = jest.fn(() => ({ where }));
  const firstInnerJoin = jest.fn(() => ({ innerJoin: secondInnerJoin }));
  const from = jest.fn(() => ({ innerJoin: firstInnerJoin }));
  return { db: { select: jest.fn(() => ({ from })) } };
}

describe('canonical meeting reindex', () => {
  it('returns only the persisted canonical projection selected by revision lineage', async () => {
    const transcription = {
      id: 'transcription-1',
      meetingId: 'meeting-1',
      fullText: 'Canonical transcript',
      language: 'en',
      confidence: null,
      wordCount: 2,
      durationSeconds: 4,
    };

    await expect(
      findCanonicalReindexTranscription(drizzleWithResult(transcription) as never, {
        organizationId: 'org-1',
        meetingId: 'meeting-1',
        revisionId: 'revision-1',
      }),
    ).resolves.toEqual(transcription);
  });

  it('returns null when canonical revision lineage is no longer current', async () => {
    await expect(
      findCanonicalReindexTranscription(drizzleWithResult(null) as never, {
        organizationId: 'org-1',
        meetingId: 'meeting-1',
        revisionId: 'revision-1',
      }),
    ).resolves.toBeNull();
  });

  it('reuses canonical persistence and never invokes Redis processing for reindex', async () => {
    const processMeeting = jest.fn();
    await expect(
      resolveMeetingProcessingTranscription(
        drizzleWithResult({
          id: 'transcription-1',
          meetingId: 'meeting-1',
          fullText: 'Canonical transcript',
          language: 'en',
          confidence: null,
          wordCount: 2,
          durationSeconds: 4,
        }) as never,
        { processMeeting },
        {
          organizationId: 'org-1',
          meetingId: 'meeting-1',
          processingGeneration: 3,
          reindexRevisionId: 'revision-1',
        },
      ),
    ).resolves.toMatchObject({ id: 'transcription-1' });
    expect(processMeeting).not.toHaveBeenCalled();
  });

  it('passes the exact processing fence to direct Redis transcription', async () => {
    const transcription = {
      id: 'transcription-1',
      meetingId: 'meeting-1',
      fullText: 'Direct transcript',
      language: 'en',
      confidence: null,
      wordCount: 2,
      durationSeconds: 4,
    };
    const processMeeting = jest.fn().mockResolvedValue(transcription);
    const fence = {
      organizationId: 'org-1',
      meetingId: 'meeting-1',
      processingGeneration: 3,
    };

    await expect(
      resolveMeetingProcessingTranscription({} as never, { processMeeting }, fence),
    ).resolves.toEqual(transcription);
    expect(processMeeting).toHaveBeenCalledWith('meeting-1', 'org-1', fence);
  });

  it('fences revision, session, meeting, organization, and canonical projection', () => {
    const source = readFileSync(resolve(__dirname, 'meeting-processing-reindex.ts'), 'utf8');

    expect(source).toContain("eq(meetingCaptureTranscriptRevisions.status, 'CANONICAL')");
    expect(source).toContain('eq(meetingCaptureSessions.meetingId, input.meetingId)');
    expect(source).toContain('eq(transcriptions.captureTranscriptRevisionId');
    expect(source).toContain("eq(transcriptions.source, 'RECALL_CANONICAL')");
    expect(source).toContain("eq(transcriptions.captureRevisionLinkState, 'CURRENT_CANONICAL')");
    expect(source).toContain('eq(transcriptions.isCanonical, true)');
  });
});
