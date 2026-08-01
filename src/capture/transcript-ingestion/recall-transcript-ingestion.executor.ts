import type { ClaimedTranscriptIngestionJob } from './transcript-ingestion-job.repository';
import type { RecallArtifactClient } from './recall-artifact-client';
import { parseRecallV111FinalTranscript } from './recall-v111-parser';
import { SecureTempTranscriptSink } from './secure-temp-transcript-sink';
import type {
  CalendarIdentityCandidate,
  ParsedRecallFinalTranscript,
} from './transcript-ingestion.types';
import type { TranscriptIngestionExecutor } from './transcript-ingestion.worker';

export const RECALL_TRANSCRIPT_INGESTION_EXECUTOR = Symbol('RECALL_TRANSCRIPT_INGESTION_EXECUTOR');

/**
 * The persistence adapter must make revision+projection+segments+search atomic,
 * then publish reindex only after commit. It receives no provider URL or raw
 * webhook payload; only the bounded downloaded bytes and strict parser output.
 */
export interface RecallTranscriptCanonicalWriter {
  calendarCandidates(input: {
    organizationId: string;
    sessionId: string;
  }): Promise<readonly CalendarIdentityCandidate[]>;
  persistCanonical(input: {
    claim: ClaimedTranscriptIngestionJob;
    transcript: ParsedRecallFinalTranscript;
    downloadedAt: Date;
  }): Promise<void>;
  emitReindex(input: {
    organizationId: string;
    meetingId: string;
    sessionId: string;
    attemptId: string;
  }): Promise<void>;
}

/** Secure-client → strict-parser → atomic-writer → post-commit-reindex ordering. */
export class RecallTranscriptIngestionExecutor implements TranscriptIngestionExecutor {
  constructor(
    private readonly client: RecallArtifactClient,
    private readonly writer: RecallTranscriptCanonicalWriter,
    private readonly emailHmacSecret: string,
    private readonly maxArtifactBytes = 1_048_576,
  ) {}

  async execute(claim: ClaimedTranscriptIngestionJob, signal?: AbortSignal): Promise<void> {
    if (this.emailHmacSecret.length < 32) {
      throw new Error('Recall transcript identity HMAC secret is not configured');
    }
    const sink = await SecureTempTranscriptSink.create(this.maxArtifactBytes);
    const selector = {
      providerAttemptId: claim.providerAttemptId,
      providerArtifactId: claim.providerArtifactId,
      providerRecordingId: claim.providerRecordingId,
      kind: 'TRANSCRIPT' as const,
    };
    try {
      if (signal) await this.client.downloadArtifact(selector, sink, signal);
      else await this.client.downloadArtifact(selector, sink);
      let raw: unknown;
      try {
        raw = JSON.parse(await sink.readUtf8());
      } catch {
        throw new Error('Recall transcript payload is invalid');
      }
      // Recall can publish transcript.done before its signed artifact has
      // converged from [] to the final participant tracks. Treat only that
      // exact documented envelope as transient; malformed non-empty content
      // still fails closed in the strict parser below.
      if (Array.isArray(raw) && raw.length === 0) {
        throw new Error('Recall transcript artifact is not ready');
      }
      const candidates = await this.writer.calendarCandidates({
        organizationId: claim.organizationId,
        sessionId: claim.sessionId,
      });
      const transcript = parseRecallV111FinalTranscript(
        raw,
        {
          organizationId: claim.organizationId,
          platform: claim.platform,
          emailHmacSecret: this.emailHmacSecret,
          calendarCandidates: candidates,
        },
        {
          providerTranscriptId: claim.providerArtifactId,
          providerRecordingId: claim.providerRecordingId,
        },
      );
      // Recording lineage must be exact. A provider payload for another recording
      // is never allowed to be promoted even if its transcript parses correctly.
      if (transcript.providerRecordingId !== claim.providerRecordingId) {
        throw new Error('Recall transcript recording lineage is invalid');
      }
      if (signal?.aborted)
        throw signal.reason ?? new Error('Recall transcript ingestion was aborted');
      await this.writer.persistCanonical({ claim, transcript, downloadedAt: new Date() });
      if (signal?.aborted)
        throw signal.reason ?? new Error('Recall transcript ingestion was aborted');
      await this.writer.emitReindex({
        organizationId: claim.organizationId,
        meetingId: claim.meetingId,
        sessionId: claim.sessionId,
        attemptId: claim.attemptId,
      });
    } finally {
      await sink.dispose();
    }
  }
}
