import { Injectable } from '@nestjs/common';
import type { CaptureActor, CaptureEntitlementResolver } from './capture-api.types';

interface EntitlementResponse {
  gates?: {
    canUseMeetingCapture?: boolean;
    reason?:
      | 'FREE_QUOTA_EXCEEDED'
      | 'TEAMS_PLAN_REQUIRED'
      | 'BUSINESSES_PLAN_REQUIRED'
      | 'PAST_DUE';
  };
}

@Injectable()
export class GatewayCaptureEntitlementResolver implements CaptureEntitlementResolver {
  async resolve(actor: CaptureActor) {
    const baseUrl = process.env.API_GATEWAY_URL;
    const key = process.env.INTERNAL_SERVICE_KEY;
    if (!baseUrl || !key) throw new Error('Capture entitlement gateway is not configured');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/api/billing/entitlement`, {
        headers: {
          'x-internal-key': key,
          'x-user-id': actor.id,
          'x-organization-id': actor.organizationId,
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Entitlement lookup failed with ${response.status}`);
      const body = (await response.json()) as EntitlementResponse;
      return {
        allowed: body.gates?.canUseMeetingCapture === true,
        ...(body.gates?.reason ? { reason: body.gates.reason } : {}),
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
