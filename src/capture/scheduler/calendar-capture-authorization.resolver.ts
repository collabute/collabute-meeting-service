import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureConsentReceipts,
  meetingCapturePolicies,
} from '../../database';
import type {
  CaptureAuthorization,
  CaptureAuthorizationResolver,
  CaptureCalendarEvent,
  CaptureProviderRegistry,
} from './capture-scheduler.types';
import { CAPTURE_PROVIDER } from './capture-scheduler.types';

@Injectable()
export class CalendarCaptureAuthorizationResolver implements CaptureAuthorizationResolver {
  constructor(
    private readonly drizzle: DrizzleService,
    @Inject(CAPTURE_PROVIDER) private readonly providers: CaptureProviderRegistry,
  ) {}

  async resolve(event: CaptureCalendarEvent): Promise<CaptureAuthorization | null> {
    const policies = await this.drizzle.db
      .select()
      .from(meetingCapturePolicies)
      .where(
        and(
          eq(meetingCapturePolicies.organizationId, event.organizationId),
          or(
            and(
              eq(meetingCapturePolicies.scope, 'USER'),
              eq(meetingCapturePolicies.userId, event.userId),
            ),
            and(
              eq(meetingCapturePolicies.scope, 'ORGANIZATION'),
              sql`${meetingCapturePolicies.userId} is null`,
            ),
          ),
        ),
      );
    const policy =
      policies.find((candidate) => candidate.scope === 'USER') ??
      policies.find((candidate) => candidate.scope === 'ORGANIZATION');
    if (
      !policy ||
      policy.mode === 'DISABLED' ||
      policy.mode === 'ASK_EACH' ||
      policy.mode === 'SELECTED' ||
      !policy.consentVersion ||
      !this.providers.has(policy.provider)
    ) {
      return null;
    }

    const [receipt] = await this.drizzle.db
      .select()
      .from(meetingCaptureConsentReceipts)
      .where(
        and(
          eq(meetingCaptureConsentReceipts.organizationId, event.organizationId),
          eq(meetingCaptureConsentReceipts.userId, event.userId),
          eq(meetingCaptureConsentReceipts.disclosureVersion, policy.consentVersion),
          eq(meetingCaptureConsentReceipts.action, 'GRANTED'),
          isNull(meetingCaptureConsentReceipts.revokedAt),
          gt(meetingCaptureConsentReceipts.expiresAt, new Date()),
        ),
      )
      .orderBy(desc(meetingCaptureConsentReceipts.occurredAt))
      .limit(1);
    if (!receipt || receipt.action !== 'GRANTED') return null;
    if (!(await this.isEntitled(event))) return null;

    return {
      policyId: policy.id,
      policyScope: policy.scope,
      policyVersion: policy.version,
      consentReceiptId: receipt.id,
      policyMode: policy.mode,
      provider: policy.provider,
      botDisplayName: policy.botDisplayName,
      captureVideo: policy.captureVideo,
      retentionHours: policy.retentionHours,
      joinLeadSeconds: policy.joinLeadSeconds,
      consentVersion: receipt.disclosureVersion,
      consentDisclosureSha256: receipt.disclosureSha256,
      consentOccurredAt: receipt.occurredAt.toISOString(),
      coreEntitled: true,
    };
  }

  private async isEntitled(event: CaptureCalendarEvent): Promise<boolean> {
    const gateway = process.env.API_GATEWAY_URL;
    const key = process.env.INTERNAL_SERVICE_KEY;
    if (!gateway || !key) return false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(`${gateway.replace(/\/$/, '')}/api/billing/entitlement`, {
        headers: {
          'x-internal-key': key,
          'x-user-id': event.userId,
          'x-organization-id': event.organizationId,
        },
        signal: controller.signal,
      });
      if (!response.ok) return false;
      const body = (await response.json()) as { gates?: { canUseMeetingCapture?: unknown } };
      return body.gates?.canUseMeetingCapture === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }
}
