import { createHmac } from 'node:crypto';
import type { RecallBotResponse, RecallWebhookEnvelope } from '../recall.types';

export const RECALL_FIXTURE_SECRET_BYTES = Buffer.from('fixture-recall-webhook-secret');
export const RECALL_FIXTURE_WEBHOOK_SECRET = `whsec_${RECALL_FIXTURE_SECRET_BYTES.toString('base64')}`;

export const recallBotFixture: RecallBotResponse = {
  id: '00000000-0000-4000-8000-000000000001',
  join_at: '2026-07-10T10:00:00.000Z',
  status_changes: [
    { code: 'ready', sub_code: null, created_at: '2026-07-10T09:59:00.000Z' },
    { code: 'joining_call', sub_code: null, created_at: '2026-07-10T10:00:00.000Z' },
    { code: 'in_call_recording', sub_code: null, created_at: '2026-07-10T10:01:00.000Z' },
    { code: 'done', sub_code: null, created_at: '2026-07-10T11:00:00.000Z' },
  ],
  metadata: { captureSessionId: 'session-1', organizationId: 'org-1' },
  recordings: [
    {
      id: '00000000-0000-4000-8000-000000000002',
      expires_at: '2026-07-11T11:00:00.000Z',
      status: { code: 'done', updated_at: '2026-07-10T11:00:00.000Z' },
      media_shortcuts: {
        transcript: {
          id: '00000000-0000-4000-8000-000000000003',
          recording_id: '00000000-0000-4000-8000-000000000002',
          expires_at: '2026-07-11T11:00:00.000Z',
          status: { code: 'done', updated_at: '2026-07-10T11:00:00.000Z' },
          data: {
            download_url:
              'https://recall-fixture.invalid/transcript.json?X-Amz-Signature=fixture-secret',
          },
        },
        video_mixed: {
          id: '00000000-0000-4000-8000-000000000004',
          recording_id: '00000000-0000-4000-8000-000000000002',
          status: { code: 'processing', updated_at: '2026-07-10T10:59:00.000Z' },
          data: null,
        },
      },
    },
  ],
};

export const recallCreatedBotFixture: RecallBotResponse = {
  id: '00000000-0000-4000-8000-000000000010',
  join_at: '2026-07-11T10:00:00.000Z',
  status_changes: [{ code: 'ready', sub_code: null, created_at: '2026-07-10T09:00:00.000Z' }],
  metadata: { captureSessionId: 'session-create' },
  recordings: [],
};

export const recallUpdatedBotFixture: RecallBotResponse = {
  ...recallCreatedBotFixture,
  join_at: '2026-07-11T12:00:00.000Z',
  status_changes: [
    { code: 'ready', sub_code: null, created_at: '2026-07-10T09:00:00.000Z' },
    // Invalid entries are ignored rather than displacing a valid lifecycle entry.
    { code: 'joining_call', sub_code: null, created_at: 'not-a-timestamp' },
  ],
};

export function recallBotWebhookFixture(
  event: string,
  code: string,
  updatedAt: string,
  subCode?: string,
): RecallWebhookEnvelope {
  return {
    event,
    data: {
      data: { code, sub_code: subCode ?? null, updated_at: updatedAt },
      bot: { id: '00000000-0000-4000-8000-000000000001', metadata: {} },
    },
  };
}

export function signedRecallWebhookFixture(
  payload: unknown,
  input: { id?: string; timestamp?: number; extraSignature?: string } = {},
) {
  const id = input.id ?? 'msg_fixture_1';
  const timestamp = String(input.timestamp ?? 1_783_676_400);
  const rawBody = Buffer.from(JSON.stringify(payload));
  const signature = createHmac('sha256', RECALL_FIXTURE_SECRET_BYTES)
    .update(`${id}.${timestamp}.`)
    .update(rawBody)
    .digest('base64');
  return {
    rawBody,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': `${input.extraSignature ? `v1,${input.extraSignature} ` : ''}v1,${signature}`,
    },
  };
}
