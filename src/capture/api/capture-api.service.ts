import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { captureCommandFingerprint } from '../../database/schema/meeting-capture.contracts';
import {
  BOT_EXECUTION_RESERVATION,
  BotExecutionConsentError,
  type BotExecutionReserver,
} from '../bot-execution/bot-execution.types';
import { captureIdentityMatches } from './capture-identity';
import { isCaptureConsentPolicyCurrent } from './capture-consent-policy';
import { CaptureApiException } from './capture-api.error';
import type {
  BrowserCaptureInput,
  CapturePolicyUpdateInput,
  ManualCaptureInput,
} from './capture-api.schemas';
import {
  CAPTURE_API_CONFIG,
  CAPTURE_API_REPOSITORY,
  CAPTURE_ENTITLEMENT_RESOLVER,
  CaptureApiPermission,
  CaptureRepositoryConflictError,
  CaptureRepositoryConsentError,
  CaptureRepositoryNotFoundError,
  CaptureRepositoryTransientError,
  type CaptureActor,
  type CaptureApiConfig,
  type CaptureApiRepository,
  type CaptureEntitlementResolver,
  type CapturePolicyView,
  type PublicCaptureDisclosure,
  type PublicCaptureReadiness,
} from './capture-api.types';

@Injectable()
export class CaptureApiService {
  private readonly logger = new Logger(CaptureApiService.name);

  constructor(
    @Inject(CAPTURE_API_REPOSITORY) private readonly repository: CaptureApiRepository,
    @Inject(CAPTURE_ENTITLEMENT_RESOLVER)
    private readonly entitlements: CaptureEntitlementResolver,
    @Inject(CAPTURE_API_CONFIG) private readonly config: CaptureApiConfig,
    @Optional()
    @Inject(BOT_EXECUTION_RESERVATION)
    private readonly botReservations?: BotExecutionReserver,
  ) {}

  async getEffectivePolicy(actor: CaptureActor) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.VIEW);
    return this.repository.getEffectivePolicy(actor.organizationId, actor.id);
  }

  async getPublicReadiness(actor: CaptureActor): Promise<PublicCaptureReadiness> {
    this.assertEnabled();
    this.assertTrustedSurface(actor);
    const policy = (await this.repository.getEffectivePolicy(actor.organizationId, actor.id))
      .effective;
    let entitlement: PublicCaptureReadiness['entitlement'] = 'UNAVAILABLE';
    try {
      entitlement = (await this.entitlements.resolve(actor)).allowed ? 'ALLOWED' : 'PLAN_REQUIRED';
    } catch {
      // Never leak upstream entitlement details to the public readiness view.
    }
    const now = new Date();
    const disclosure = await this.repository.getActiveDisclosure(
      actor.captureProvenance!.surface,
      now,
    );
    const consentAccepted = disclosure
      ? await this.repository.hasCurrentConsent({
          organizationId: actor.organizationId,
          userId: actor.id,
          surface: actor.captureProvenance!.surface,
          clientSessionId: actor.captureProvenance!.clientSessionId,
          now,
        })
      : false;
    return {
      trustedSurface: actor.captureProvenance!.surface,
      rolloutEnabled: true,
      permissionGranted: actor.permissions.includes(CaptureApiPermission.USE),
      entitlement,
      calendar: 'NOT_REQUIRED_FOR_MANUAL',
      policyMode: policy.mode,
      consentRequired: !disclosure || !consentAccepted,
      disclosure,
      supportedPlatforms: ['GOOGLE_MEET', 'ZOOM'],
      actions: ['CREATE_MANUAL', 'VIEW', 'CANCEL', 'RETRY', 'REJOIN'],
    };
  }

  async updateEffectivePolicy(
    actor: CaptureActor,
    input: CapturePolicyUpdateInput & { scope: 'ORGANIZATION' | 'USER' },
  ) {
    this.assertEnabled();
    this.assertPermission(
      actor,
      input.scope === 'ORGANIZATION' ? CaptureApiPermission.MANAGE : CaptureApiPermission.USE,
    );
    if (input.scope === 'ORGANIZATION' && !['admin', 'owner'].includes(actor.role)) {
      throw new CaptureApiException(
        'CAPTURE_FORBIDDEN',
        'forbidden',
        'Only workspace admins can change the organization capture policy.',
      );
    }
    let consentVersion: string | null = null;
    if (input.mode !== 'DISABLED') {
      await this.assertEntitled(actor);
      consentVersion = (await this.requireCurrentConsent(actor)).version;
    }
    return this.runRepository(() =>
      this.repository.updatePolicy({
        organizationId: actor.organizationId,
        actorUserId: actor.id,
        scope: input.scope,
        expectedVersion: input.expectedVersion,
        mode: input.mode,
        botDisplayName: input.botDisplayName,
        captureVideo: input.captureVideo,
        retentionHours: input.retentionHours,
        joinLeadSeconds: input.joinLeadSeconds,
        consentVersion,
      }),
    );
  }

  async listUpcoming(actor: CaptureActor, limit: number) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.VIEW);
    return this.repository.listUpcoming(actor.organizationId, actor.id, limit);
  }

  async createManual(actor: CaptureActor, idempotencyKey: string, input: ManualCaptureInput) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.USE);
    await this.assertEntitled(actor);
    const platform = this.validateManualTarget(input);
    const policy = (await this.repository.getEffectivePolicy(actor.organizationId, actor.id))
      .effective;
    await this.assertUsablePolicy(actor, policy);
    const intent = await this.runRepository(() =>
      this.repository.reserveManual({
        organizationId: actor.organizationId,
        userId: actor.id,
        surface: actor.captureProvenance!.surface,
        clientSessionId: actor.captureProvenance!.clientSessionId,
        idempotencyKey,
        meetingUrl: input.meetingUrl,
        platform,
        ...(input.scheduledJoinAt ? { scheduledJoinAt: input.scheduledJoinAt } : {}),
        ...(input.calendarEventId ? { calendarEventId: input.calendarEventId } : {}),
        policy,
      }),
    );
    if (!intent.captureId)
      throw new CaptureApiException(
        'CAPTURE_CONFLICT',
        'conflict',
        'Capture reservation was not created.',
      );
    return this.reserveBotExecution(actor, intent.captureId, {
      action: 'MANUAL_CREATE',
      idempotencyKey,
    });
  }

  async createBrowser(actor: CaptureActor, idempotencyKey: string, input: BrowserCaptureInput) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.USE);
    await this.assertEntitled(actor);
    if (actor.captureProvenance!.surface !== 'BROWSER_EXTENSION') {
      throw new CaptureApiException(
        'CAPTURE_FORBIDDEN',
        'forbidden',
        'Only a paired browser companion can report an in-browser meeting.',
      );
    }
    if (!captureIdentityMatches(input.signedInEmail, actor.email)) {
      throw new CaptureApiException(
        'CAPTURE_FORBIDDEN',
        'forbidden',
        'This browser is connected to a different Collabute account than the Google account in this meeting.',
      );
    }
    const platform = this.validateBrowserTarget(input);
    const policy = (await this.repository.getEffectivePolicy(actor.organizationId, actor.id))
      .effective;
    if (policy.mode !== 'ALL_ELIGIBLE') {
      throw new CaptureApiException(
        'CAPTURE_CONFLICT',
        'conflict',
        'Set the notetaker to all eligible meetings before enabling browser auto-capture.',
      );
    }
    await this.assertUsablePolicy(actor, policy);
    const intent = await this.runRepository(() =>
      this.repository.reserveManual({
        organizationId: actor.organizationId,
        userId: actor.id,
        surface: actor.captureProvenance!.surface,
        clientSessionId: actor.captureProvenance!.clientSessionId,
        idempotencyKey,
        meetingUrl: input.meetingUrl,
        platform,
        source: 'BROWSER',
        policy,
      }),
    );
    if (!intent.captureId) {
      throw new CaptureApiException(
        'CAPTURE_CONFLICT',
        'conflict',
        'Capture reservation was not created.',
      );
    }
    // The reservation may have converged with another browser event or a
    // calendar-backed session. Re-enter the server-derived BOT reservation so
    // its own durable idempotency key returns the real command ID instead of
    // exposing a session ID as a fake command acknowledgement.
    return this.reserveBotExecution(actor, intent.captureId, {
      action: 'MANUAL_CREATE',
      idempotencyKey,
    });
  }

  async acceptCurrentDisclosure(
    actor: CaptureActor,
    idempotencyKey: string,
  ): Promise<PublicCaptureDisclosure> {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.USE);
    return this.runRepository(() =>
      this.repository.acceptActiveDisclosure({
        organizationId: actor.organizationId,
        userId: actor.id,
        surface: actor.captureProvenance!.surface,
        clientSessionId: actor.captureProvenance!.clientSessionId,
        idempotencyKey,
        now: new Date(),
      }),
    );
  }

  getCommand(actor: CaptureActor, commandId: string) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.VIEW);
    return this.requireResult(this.repository.getCommand(actor.organizationId, commandId));
  }

  getCapture(actor: CaptureActor, captureId: string) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.VIEW);
    return this.requireResult(this.repository.getCapture(actor.organizationId, captureId));
  }

  cancel(actor: CaptureActor, captureId: string, idempotencyKey: string) {
    return this.reserveSessionCommand(actor, captureId, idempotencyKey, 'CANCEL', 'USER_REQUESTED');
  }

  async retry(actor: CaptureActor, captureId: string, idempotencyKey: string) {
    await this.assertEntitledAction(actor);
    return this.reserveSessionCommand(actor, captureId, idempotencyKey, 'RETRY', 'PROVIDER_RETRY');
  }

  async rejoin(actor: CaptureActor, captureId: string, idempotencyKey: string) {
    await this.assertEntitledAction(actor);
    return this.reserveSessionCommand(actor, captureId, idempotencyKey, 'REJOIN', 'RECOVERY');
  }

  async getNotes(actor: CaptureActor, captureId: string) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.VIEW);
    return this.requireResult(this.repository.getNotes(actor.organizationId, captureId));
  }

  private async reserveSessionCommand(
    actor: CaptureActor,
    sessionId: string,
    idempotencyKey: string,
    type: 'CANCEL' | 'RETRY' | 'REJOIN',
    reasonCode: 'USER_REQUESTED' | 'PROVIDER_RETRY' | 'RECOVERY',
  ) {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.USE);
    if (type === 'RETRY' || type === 'REJOIN') {
      // A retry/rejoin mints a fresh BOT ownership generation.  It must use
      // the currently-effective server policy and consent, not the snapshot
      // from the failed session.  The reservation repository repeats this
      // check under its authority transaction to close the TOCTOU window.
      const policy = (await this.repository.getEffectivePolicy(actor.organizationId, actor.id))
        .effective;
      await this.assertUsablePolicy(actor, policy);
      await this.runRepository(() =>
        this.repository.assertBotSessionAction({
          organizationId: actor.organizationId,
          userId: actor.id,
          canManage: actor.permissions.includes(CaptureApiPermission.MANAGE),
          sessionId,
          type,
        }),
      );
      return this.reserveBotExecution(actor, sessionId, { action: type, idempotencyKey });
    }
    return this.runRepository(() =>
      this.repository.reserveSessionCommand({
        organizationId: actor.organizationId,
        userId: actor.id,
        canManage: actor.permissions.includes(CaptureApiPermission.MANAGE),
        idempotencyKey,
        sessionId,
        type,
        reasonCode,
      }),
    );
  }

  private async reserveBotExecution(
    actor: CaptureActor,
    sessionId: string,
    intent: { action: 'MANUAL_CREATE' | 'RETRY' | 'REJOIN'; idempotencyKey: string },
  ) {
    if (!this.botReservations) {
      throw new CaptureApiException(
        'CAPTURE_DISABLED',
        'disabled',
        'The trusted bot execution path is unavailable in this environment.',
      );
    }
    try {
      const reservation = await this.botReservations.reserve({
        provenance: actor.captureProvenance!,
        sessionId,
        intent,
      });
      return {
        commandId: reservation.commandId,
        status: reservation.status,
        replayed: reservation.replayed,
        captureId: sessionId,
      };
    } catch (error) {
      if (error instanceof BotExecutionConsentError) {
        throw new CaptureApiException(
          'CAPTURE_CONSENT_REVOKED',
          'consent',
          'The consent receipt is invalid or no longer applicable.',
        );
      }
      const failure = this.describeReservationFailure(error);
      this.logger.warn(
        `bot_execution_reservation_failed ${JSON.stringify({ captureId: sessionId, ...failure })}`,
      );
      if (intent.action === 'MANUAL_CREATE') {
        try {
          await this.repository.failUnstartedReservation({
            organizationId: actor.organizationId,
            sessionId,
            failureCode: 'bot_reservation_failed',
          });
        } catch (terminalizationError) {
          this.logger.error(
            `bot_execution_reservation_terminalization_failed ${JSON.stringify({
              captureId: sessionId,
              ...this.describeReservationFailure(terminalizationError),
            })}`,
          );
        }
      }
      throw new CaptureApiException(
        'CAPTURE_CONFLICT',
        'conflict',
        'The notetaker could not be safely reserved for this meeting.',
      );
    }
  }

  private validateManualTarget(input: ManualCaptureInput): 'GOOGLE_MEET' | 'ZOOM' {
    let platform: 'GOOGLE_MEET' | 'ZOOM';
    try {
      const url = new URL(input.meetingUrl);
      platform = url.hostname === 'meet.google.com' ? 'GOOGLE_MEET' : 'ZOOM';
      captureCommandFingerprint({
        type: 'PLAN',
        target: { kind: 'MANUAL' },
        payloadVersion: 1,
        payload: {
          meetingUrl: input.meetingUrl,
          platform,
          ...(input.scheduledJoinAt ? { scheduledJoinAt: input.scheduledJoinAt } : {}),
          ...(input.calendarEventId ? { calendarEventId: input.calendarEventId } : {}),
        },
      });
    } catch {
      throw new CaptureApiException(
        'CAPTURE_INVALID_MEETING_URL',
        'invalid',
        'Use a canonical direct Google Meet or Zoom HTTPS link.',
      );
    }
    return platform;
  }

  private describeReservationFailure(error: unknown): {
    errorName: string;
    errorCode?: string;
    errorConstraint?: string;
  } {
    let current: unknown = error;
    let deepest: unknown = error;
    while (current && typeof current === 'object') {
      deepest = current;
      current = (current as { cause?: unknown }).cause;
    }
    const details =
      deepest && typeof deepest === 'object'
        ? (deepest as {
            name?: unknown;
            message?: unknown;
            code?: unknown;
            constraint?: unknown;
          })
        : {};
    return {
      errorName: typeof details.name === 'string' ? details.name : 'UnknownError',
      ...(typeof details.code === 'string' ? { errorCode: details.code } : {}),
      ...(typeof details.constraint === 'string' ? { errorConstraint: details.constraint } : {}),
    };
  }

  private validateBrowserTarget(input: BrowserCaptureInput): 'GOOGLE_MEET' {
    try {
      const url = new URL(input.meetingUrl);
      if (url.protocol !== 'https:' || url.hostname !== 'meet.google.com') throw new Error();
      captureCommandFingerprint({
        type: 'PLAN',
        target: { kind: 'MANUAL' },
        payloadVersion: 1,
        payload: { meetingUrl: input.meetingUrl, platform: 'GOOGLE_MEET' },
      });
      return 'GOOGLE_MEET';
    } catch {
      throw new CaptureApiException(
        'CAPTURE_INVALID_MEETING_URL',
        'invalid',
        'Browser auto-capture only accepts a direct HTTPS Google Meet link.',
      );
    }
  }

  private async assertUsablePolicy(actor: CaptureActor, policy: CapturePolicyView): Promise<void> {
    if (policy.mode === 'DISABLED') {
      throw new CaptureApiException(
        'CAPTURE_CONSENT_REQUIRED',
        'consent',
        'Enable meeting capture before sending the notetaker.',
      );
    }
    const disclosure = await this.requireCurrentConsent(actor);
    if (
      !isCaptureConsentPolicyCurrent({
        surface: actor.captureProvenance!.surface,
        policyConsentVersion: policy.consentVersion,
        disclosureVersion: disclosure.version,
      })
    ) {
      throw new CaptureApiException(
        'CAPTURE_CONSENT_REQUIRED',
        'consent',
        'Accept the disclosure version required by the current capture policy before sending the notetaker.',
      );
    }
  }

  private async requireCurrentConsent(actor: CaptureActor): Promise<PublicCaptureDisclosure> {
    const now = new Date();
    const surface = actor.captureProvenance!.surface;
    const disclosure = await this.repository.getActiveDisclosure(surface, now);
    const accepted =
      disclosure &&
      (await this.repository.hasCurrentConsent({
        organizationId: actor.organizationId,
        userId: actor.id,
        surface,
        clientSessionId: actor.captureProvenance!.clientSessionId,
        now,
      }));
    if (!disclosure || !accepted) {
      throw new CaptureApiException(
        'CAPTURE_CONSENT_REQUIRED',
        'consent',
        'Accept the current server-provided capture disclosure before sending the notetaker.',
      );
    }
    return disclosure;
  }

  private async assertEntitledAction(actor: CaptureActor): Promise<void> {
    this.assertEnabled();
    this.assertPermission(actor, CaptureApiPermission.USE);
    await this.assertEntitled(actor);
  }

  private async assertEntitled(actor: CaptureActor): Promise<void> {
    let result;
    try {
      result = await this.entitlements.resolve(actor);
    } catch {
      throw new CaptureApiException(
        'CAPTURE_TRANSIENT_FAILURE',
        'transient',
        'Capture entitlement could not be verified. Please retry.',
      );
    }
    if (!result.allowed) {
      throw new CaptureApiException(
        'CAPTURE_PLAN_REQUIRED',
        'plan',
        'Meeting capture is unavailable on the current workspace plan.',
        result.reason ? { reason: result.reason } : undefined,
      );
    }
  }

  private async requireResult<T>(result: Promise<T | null>): Promise<T> {
    const value = await result;
    if (!value) {
      throw new CaptureApiException('CAPTURE_NOT_FOUND', 'not_found', 'Capture was not found.');
    }
    return value;
  }

  private assertEnabled(): void {
    if (!this.config.enabled) {
      throw new CaptureApiException(
        'CAPTURE_DISABLED',
        'disabled',
        'Meeting capture is not enabled for this environment.',
      );
    }
  }

  private assertPermission(actor: CaptureActor, permission: string): void {
    this.assertTrustedSurface(actor);
    if (!actor.permissions.includes(permission)) {
      throw new CaptureApiException(
        'CAPTURE_FORBIDDEN',
        'forbidden',
        'You do not have permission to perform this capture action.',
      );
    }
  }

  private assertTrustedSurface(actor: CaptureActor): void {
    const provenance = actor.captureProvenance;
    if (
      !provenance ||
      provenance.trusted !== true ||
      provenance.organizationId !== actor.organizationId ||
      provenance.userId !== actor.id ||
      !['WEB', 'DESKTOP', 'BROWSER_EXTENSION'].includes(provenance.surface) ||
      provenance.provenanceExpiresAt.getTime() <= Date.now()
    ) {
      throw new CaptureApiException(
        'CAPTURE_FORBIDDEN',
        'forbidden',
        'A current trusted web, desktop, or browser companion capture session is required.',
      );
    }
  }

  private async runRepository<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof CaptureApiException) throw error;
      if (error instanceof CaptureRepositoryConflictError) {
        throw new CaptureApiException(
          'CAPTURE_CONFLICT',
          'conflict',
          'This request conflicts with an earlier operation.',
        );
      }
      if (error instanceof CaptureRepositoryNotFoundError) {
        throw new CaptureApiException('CAPTURE_NOT_FOUND', 'not_found', 'Capture was not found.');
      }
      if (error instanceof CaptureRepositoryConsentError) {
        throw new CaptureApiException(
          'CAPTURE_CONSENT_REVOKED',
          'consent',
          'The consent receipt is invalid or no longer applicable.',
        );
      }
      if (error instanceof CaptureRepositoryTransientError) {
        throw new CaptureApiException(
          'CAPTURE_TRANSIENT_FAILURE',
          'transient',
          'The capture service is temporarily unavailable.',
        );
      }
      if (this.hasDatabaseCode(error, '23505')) {
        throw new CaptureApiException(
          'CAPTURE_CONFLICT',
          'conflict',
          'A concurrent request already reserved this operation. Retry with the same idempotency key.',
        );
      }
      throw error;
    }
  }

  private hasDatabaseCode(error: unknown, code: string): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
      if ('code' in current && current.code === code) return true;
      current = 'cause' in current ? current.cause : null;
    }
    return false;
  }
}
