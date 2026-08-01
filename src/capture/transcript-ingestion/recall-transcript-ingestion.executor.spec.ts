import type { ClaimedTranscriptIngestionJob } from './transcript-ingestion-job.repository';
import { RecallTranscriptIngestionExecutor } from './recall-transcript-ingestion.executor';

const claim: ClaimedTranscriptIngestionJob = {
  jobId: 'job-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  attemptId: 'attempt-1',
  artifactId: 'artifact-1',
  providerArtifactId: 'artifact-provider-1',
  providerRecordingId: 'recording-1',
  providerAttemptId: 'bot-1',
  platform: 'ZOOM',
  meetingId: 'meeting-1',
  ownershipGeneration: 1,
  jobLeaseGeneration: 1,
  leaseToken: 'secret',
};

function payload(recordingId = 'recording-1') {
  return JSON.stringify({
    id: 'transcript-1',
    recording_id: recordingId,
    revision: 1,
    participants: [{ id: 'p-1', name: 'A' }],
    utterances: [
      {
        id: 'u-1',
        participant_id: 'p-1',
        text: 'hello',
        start_timestamp: 0,
        end_timestamp: 1,
        source_ordinal: 1,
        is_final: true,
      },
    ],
  });
}

describe('RecallTranscriptIngestionExecutor', () => {
  it('uses the secure artifact boundary, exact recording lineage, then writes and reindexes in order', async () => {
    const calls: string[] = [];
    const client = {
      downloadArtifact: jest.fn(
        async (
          _selector: unknown,
          sink: { write(chunk: Uint8Array): Promise<void>; complete(): Promise<void> },
        ) => {
          calls.push('download');
          await sink.write(Buffer.from(payload()));
          await sink.complete();
        },
      ),
    };
    const writer = {
      calendarCandidates: jest.fn(async () => {
        calls.push('candidates');
        return [];
      }),
      persistCanonical: jest.fn(async () => {
        calls.push('persist');
      }),
      emitReindex: jest.fn(async () => {
        calls.push('reindex');
      }),
    };
    const executor = new RecallTranscriptIngestionExecutor(client as never, writer, 's'.repeat(32));
    await executor.execute(claim);
    expect(client.downloadArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'TRANSCRIPT', providerRecordingId: 'recording-1' }),
      expect.anything(),
    );
    expect(calls).toEqual(['download', 'candidates', 'persist', 'reindex']);
    expect(writer.persistCanonical).toHaveBeenCalledWith(
      expect.objectContaining({
        claim,
        transcript: expect.objectContaining({ providerRecordingId: 'recording-1' }),
      }),
    );
  });

  it('rejects a parsed cross-recording payload before projection or reindex', async () => {
    const client = {
      downloadArtifact: jest.fn(
        async (
          _selector: unknown,
          sink: { write(chunk: Uint8Array): Promise<void>; complete(): Promise<void> },
        ) => {
          await sink.write(Buffer.from(payload('other-recording')));
          await sink.complete();
        },
      ),
    };
    const writer = {
      calendarCandidates: jest.fn(async () => []),
      persistCanonical: jest.fn(),
      emitReindex: jest.fn(),
    };
    const executor = new RecallTranscriptIngestionExecutor(client as never, writer, 's'.repeat(32));
    await expect(executor.execute(claim)).rejects.toThrow(/lineage/);
    expect(writer.persistCanonical).not.toHaveBeenCalled();
    expect(writer.emitReindex).not.toHaveBeenCalled();
  });

  it('retries a temporarily empty completed artifact and persists only after it converges', async () => {
    let download = 0;
    const client = {
      downloadArtifact: jest.fn(
        async (
          _selector: unknown,
          sink: { write(chunk: Uint8Array): Promise<void>; complete(): Promise<void> },
        ) => {
          download += 1;
          await sink.write(Buffer.from(download === 1 ? '[]' : payload()));
          await sink.complete();
        },
      ),
    };
    const writer = {
      calendarCandidates: jest.fn(async () => []),
      persistCanonical: jest.fn(),
      emitReindex: jest.fn(),
    };
    const executor = new RecallTranscriptIngestionExecutor(client as never, writer, 's'.repeat(32));

    await expect(executor.execute(claim)).rejects.toThrow(
      'Recall transcript artifact is not ready',
    );
    expect(writer.calendarCandidates).not.toHaveBeenCalled();
    expect(writer.persistCanonical).not.toHaveBeenCalled();
    expect(writer.emitReindex).not.toHaveBeenCalled();

    await expect(executor.execute(claim)).resolves.toBeUndefined();
    expect(client.downloadArtifact).toHaveBeenCalledTimes(2);
    expect(writer.persistCanonical).toHaveBeenCalledTimes(1);
    expect(writer.emitReindex).toHaveBeenCalledTimes(1);
  });
});
