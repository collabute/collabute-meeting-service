import { getTableConfig } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  meetingProcessingOutboxStatusEnum,
  meetingProcessingReasonEnum,
} from './enums';
import { meetingProcessingOutbox } from './meeting-processing';
import { meetings } from './meetings';

describe('meeting processing schema contracts', () => {
  it('tracks a nonnegative active processing generation on meetings', () => {
    const config = getTableConfig(meetings);
    const generation = config.columns.find(
      (column) => column.name === 'active_processing_generation',
    );

    expect(generation).toMatchObject({
      notNull: true,
      hasDefault: true,
      default: 0,
    });
    expect(config.checks.map((constraint) => constraint.name)).toContain(
      'meetings_active_processing_generation_check',
    );
  });

  it('defines canonical processing reasons and outbox states', () => {
    expect(meetingProcessingReasonEnum.enumValues).toEqual([
      'MEETING_ENDED',
      'TRANSCRIPT_REINDEX',
      'RECOVERY',
    ]);
    expect(meetingProcessingOutboxStatusEnum.enumValues).toEqual([
      'PENDING',
      'LEASED',
      'COMPLETED',
      'DEAD_LETTER',
    ]);
  });

  it('defines tenant-fenced generation-idempotent processing state', () => {
    const config = getTableConfig(meetingProcessingOutbox);
    const generationIndex = config.indexes.find(
      (index) => index.config.name === 'meeting_processing_outbox_generation_uidx',
    );
    const revisionIndex = config.indexes.find(
      (index) => index.config.name === 'meeting_processing_outbox_revision_uidx',
    );

    expect(config.name).toBe('meeting_processing_outbox');
    expect(config.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'organization_id',
        'meeting_id',
        'processing_generation',
        'reason',
        'capture_session_id',
        'transcript_revision_id',
        'status',
        'attempt_count',
        'max_attempts',
        'lease_generation',
        'lease_token_sha256',
        'lease_expires_at',
        'next_run_at',
        'completed_at',
        'dead_lettered_at',
        'last_error_code',
      ]),
    );
    expect(generationIndex?.config.unique).toBe(true);
    expect(
      generationIndex?.config.columns.map((column) =>
        'name' in column ? column.name : undefined,
      ),
    ).toEqual(['organization_id', 'meeting_id', 'processing_generation']);
    expect(revisionIndex?.config.unique).toBe(true);
    expect(revisionIndex?.config.where).toBeDefined();
    expect(
      revisionIndex?.config.columns.map((column) =>
        'name' in column ? column.name : undefined,
      ),
    ).toEqual(['organization_id', 'transcript_revision_id']);
    expect(config.indexes.map((index) => index.config.name)).toEqual(
      expect.arrayContaining([
        'meeting_processing_outbox_ready_idx',
        'meeting_processing_outbox_lease_idx',
      ]),
    );
    expect(config.foreignKeys.map((key) => key.getName())).toEqual(
      expect.arrayContaining([
        'meeting_processing_outbox_meeting_tenant_fk',
        'meeting_processing_outbox_session_tenant_fk',
        'meeting_processing_outbox_revision_tenant_fk',
      ]),
    );
    expect(config.columns.find((column) => column.name === 'reason')?.notNull).toBe(true);
    expect(
      config.columns.find((column) => column.name === 'capture_session_id')?.notNull,
    ).toBe(false);
    expect(
      config.columns.find((column) => column.name === 'transcript_revision_id')?.notNull,
    ).toBe(false);
    expect(config.checks.map((constraint) => constraint.name)).toEqual(
      expect.arrayContaining([
        'meeting_processing_outbox_generation_check',
        'meeting_processing_outbox_reason_lineage_check',
        'meeting_processing_outbox_state_check',
      ]),
    );
  });

  it('rejects NULL lease and dead-letter fields instead of accepting CHECK UNKNOWN', () => {
    const source = readFileSync(resolve(__dirname, 'meeting-processing.ts'), 'utf8');

    expect(source).toContain(
      '${table.leaseTokenSha256} is not null and ${table.leaseTokenSha256} ~',
    );
    expect(source).toContain(
      '${table.leaseExpiresAt} is not null and ${table.leaseExpiresAt} >',
    );
    expect(source).toContain(
      '${table.lastErrorCode} is not null and ${table.lastErrorCode} in',
    );
  });
});
