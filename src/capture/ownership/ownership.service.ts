import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  DEFAULT_CAPTURE_MODE_CONTROLS,
  resolvePreferredCaptureMode,
} from '../../database/schema/meeting-capture.contracts';
import { assertTrustedBotProvenance } from './trusted-provenance';
import type {
  CaptureOwnershipRepository,
  CaptureOwnershipTransaction,
} from './ownership.repository';
import type {
  CaptureOccurrenceRequest,
  CaptureOwnershipClaim,
  CaptureOwnershipDecision,
  TrustedCaptureProvenance,
  LocalCaptureFence,
} from './ownership.types';
import type { InngestService } from '../../inngest/inngest.service';

export interface CaptureOwnershipRollout {
  masterEnabled: boolean;
  shadowMode: boolean;
  providerEnabled: boolean;
  webBotEnabled: boolean;
  desktopBotEnabled: boolean;
}

export const SAFE_OFF_OWNERSHIP_ROLLOUT: CaptureOwnershipRollout = {
  masterEnabled: false,
  shadowMode: true,
  providerEnabled: false,
  webBotEnabled: false,
  desktopBotEnabled: false,
};

/** Keeps consumers from loading the Drizzle adapter just to name this service. */
export const CAPTURE_OWNERSHIP_REPOSITORY = Symbol('CAPTURE_OWNERSHIP_REPOSITORY');

@Injectable()
export class CaptureOwnershipService {
  constructor(
    @Inject(CAPTURE_OWNERSHIP_REPOSITORY)
    private readonly repository: CaptureOwnershipRepository,
    private readonly rollout: CaptureOwnershipRollout = SAFE_OFF_OWNERSHIP_ROLLOUT,
    private readonly inngest?: Pick<InngestService, 'dispatchMeetingProcessing'>,
  ) {}

  async resolveDecision(input: {
    provenance: TrustedCaptureProvenance;
    occurrence: CaptureOccurrenceRequest;
    cohortKey: string;
    /**
     * Internal-only manual desktop path for a session whose persisted capture
     * policy has already opted into eligible meeting bots. This is never
     * accepted from an HTTP or IPC payload.
     */
    allowOptedInDesktopBot?: boolean;
  }): Promise<CaptureOwnershipDecision> {
    const provenance = assertTrustedBotProvenance(input.provenance);
    const { preference, controls } = await this.repository.loadPreferenceAndControls(
      provenance.organizationId,
      provenance.userId,
    );
    if (
      preference?.webMode === 'LOCAL_SYSTEM_AUDIO' ||
      controls?.forcedWebMode === 'LOCAL_SYSTEM_AUDIO'
    ) {
      throw new Error('Persisted web capture mode is invalid');
    }
    const effectivePreference = preference
      ? { webMode: preference.webMode, desktopMode: preference.desktopMode }
      : null;
    const effectiveControls = controls
      ? {
          allowWebBot: controls.allowWebBot,
          allowDesktopBot: controls.allowDesktopBot,
          allowDesktopLocal: controls.allowDesktopLocal,
          allowCalendarAutomation: controls.allowCalendarAutomation,
          forcedWebMode: controls.forcedWebMode as 'BOT' | 'DISABLED' | null,
          forcedDesktopMode: controls.forcedDesktopMode,
          webBotRolloutPercent: controls.webBotRolloutPercent,
          desktopBotRolloutPercent: controls.desktopBotRolloutPercent,
          ownershipEnforcementPercent: controls.ownershipEnforcementPercent,
        }
      : DEFAULT_CAPTURE_MODE_CONTROLS;
    const baseDecision = resolvePreferredCaptureMode({
      surface: provenance.surface,
      preference: effectivePreference,
      controls: effectiveControls,
      cohortKey: input.cohortKey,
    });
    const optedInDesktopBot =
      input.allowOptedInDesktopBot === true &&
      provenance.surface === 'DESKTOP' &&
      effectiveControls.forcedDesktopMode === null &&
      effectiveControls.allowDesktopBot &&
      effectivePreference?.desktopMode !== 'DISABLED' &&
      baseDecision.mode === 'LOCAL_SYSTEM_AUDIO';
    const decision = optedInDesktopBot
      ? { ...baseDecision, mode: 'BOT' as const, decisionSource: 'USER_PREFERENCE' as const }
      : baseDecision;
    const occurrence = await this.repository.resolveOccurrence({
      ...input.occurrence,
      organizationId: provenance.organizationId,
      desiredMode: decision.mode,
      decisionSource: decision.decisionSource,
      preferenceVersion: preference?.version ?? null,
      policyVersion: controls?.version ?? null,
      createdByUserId: provenance.userId,
    });
    const surfaceRollout =
      provenance.surface === 'DESKTOP'
        ? this.rollout.desktopBotEnabled
        : this.rollout.webBotEnabled;
    return {
      occurrenceId: occurrence.id,
      ...decision,
      controls: effectiveControls,
      providerAllowed:
        this.rollout.masterEnabled &&
        !this.rollout.shadowMode &&
        this.rollout.providerEnabled &&
        surfaceRollout &&
        decision.mode === 'BOT',
    };
  }

  async claimBot(input: {
    provenance: TrustedCaptureProvenance;
    occurrenceId: string;
    canonicalTargetSha256: string;
    expectedGeneration: number;
    decision: CaptureOwnershipDecision;
    now: Date;
  }): Promise<CaptureOwnershipClaim | null> {
    const provenance = assertTrustedBotProvenance(input.provenance);
    if (input.decision.mode !== 'BOT') throw new Error('BOT ownership decision is required');
    if (!input.decision.providerAllowed) {
      if (this.rollout.shadowMode || !input.decision.enforced) return null;
      throw new Error('BOT provider rollout is disabled');
    }
    const leaseToken = randomBytes(32).toString('base64url');
    const row = await this.repository.claim({
      organizationId: provenance.organizationId,
      occurrenceId: input.occurrenceId,
      canonicalTargetSha256: input.canonicalTargetSha256,
      expectedGeneration: input.expectedGeneration,
      ownerMode: 'BOT',
      leaseToken,
      provenance,
      reason:
        input.decision.decisionSource === 'LEGACY'
          ? 'LEGACY_COMPATIBILITY'
          : input.decision.decisionSource,
      decisionSource: input.decision.decisionSource,
      now: input.now,
    });
    return {
      ownershipId: row.id,
      organizationId: row.organizationId,
      occurrenceId: row.occurrenceId,
      canonicalTargetSha256: row.canonicalTargetSha256,
      state: row.state,
      ownerMode: row.ownerMode,
      ownerSurface: row.ownerSurface,
      generation: row.generation,
      leaseExpiresAt: row.leaseExpiresAt!,
      leaseToken,
    };
  }

  isEnforced(decision: Pick<CaptureOwnershipDecision, 'enforced'>): boolean {
    return this.rollout.masterEnabled && !this.rollout.shadowMode && decision.enforced;
  }

  /** Resolves the rollout decision before a desktop quick-start may use legacy flow. */
  async requiresLocalOwnership(input: {
    provenance: TrustedCaptureProvenance;
    occurrence: CaptureOccurrenceRequest;
    cohortKey: string;
  }): Promise<boolean> {
    const provenance = await this.assertTrustedProvenance(input.provenance);
    if (provenance.surface !== 'DESKTOP') return false;
    const decision = await this.resolveDecision({ ...input, provenance });
    return this.isEnforced(decision) && decision.mode === 'LOCAL_SYSTEM_AUDIO';
  }

  /**
   * A desktop client with a modern signed provenance envelope must not fall
   * back to an unmapped/manual recording once its cohort is enforced.  There
   * is no meeting URL from which to derive an occurrence in this case, so the
   * only safe action is to reject the start and require the ownership-aware
   * quick-start flow.
   */
  async requiresLocalOwnershipForUnmappedDesktopStart(input: {
    provenance: TrustedCaptureProvenance;
    cohortKey: string;
  }): Promise<boolean> {
    const provenance = await this.assertTrustedProvenance(input.provenance);
    if (provenance.surface !== 'DESKTOP') return false;
    const { preference, controls } = await this.repository.loadPreferenceAndControls(
      provenance.organizationId,
      provenance.userId,
    );
    if (
      preference?.webMode === 'LOCAL_SYSTEM_AUDIO' ||
      controls?.forcedWebMode === 'LOCAL_SYSTEM_AUDIO'
    ) {
      throw new Error('Persisted web capture mode is invalid');
    }
    const decision = resolvePreferredCaptureMode({
      surface: provenance.surface,
      preference: preference
        ? { webMode: preference.webMode, desktopMode: preference.desktopMode }
        : null,
      controls: controls
        ? {
            allowWebBot: controls.allowWebBot,
            allowDesktopBot: controls.allowDesktopBot,
            allowDesktopLocal: controls.allowDesktopLocal,
            allowCalendarAutomation: controls.allowCalendarAutomation,
            forcedWebMode: controls.forcedWebMode as 'BOT' | 'DISABLED' | null,
            forcedDesktopMode: controls.forcedDesktopMode,
            webBotRolloutPercent: controls.webBotRolloutPercent,
            desktopBotRolloutPercent: controls.desktopBotRolloutPercent,
            ownershipEnforcementPercent: controls.ownershipEnforcementPercent,
          }
        : DEFAULT_CAPTURE_MODE_CONTROLS,
      cohortKey: input.cohortKey,
    });
    return this.isEnforced(decision) && decision.mode === 'LOCAL_SYSTEM_AUDIO';
  }

  async assertTrustedProvenance(provenance: TrustedCaptureProvenance, now = new Date()) {
    const trusted = assertTrustedBotProvenance(provenance);
    if (trusted.surface === 'BROWSER_EXTENSION') {
      await this.repository.assertActiveBrowserCompanionInstallation({
        id: trusted.clientSessionId,
        organizationId: trusted.organizationId,
        userId: trusted.userId,
        membershipId: trusted.membershipId,
        installationIdSha256: trusted.installationIdSha256!,
        version: trusted.provenanceVersion,
      });
      return trusted;
    }
    await this.repository.assertActiveClientSession({
      id: trusted.clientSessionId,
      organizationId: trusted.organizationId,
      userId: trusted.userId,
      membershipId: trusted.membershipId,
      surface: trusted.surface as 'WEB' | 'DESKTOP',
      installationIdSha256: trusted.installationIdSha256,
      version: trusted.provenanceVersion,
      now,
    });
    return trusted;
  }

  async assertLocalFence(input: {
    provenance: TrustedCaptureProvenance;
    occurrenceId: string;
    meetingId: string;
    fence: LocalCaptureFence;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    const provenance = await this.assertTrustedProvenance(input.provenance, now);
    if (provenance.surface !== 'DESKTOP') {
      throw new Error('Local capture requires trusted DESKTOP provenance');
    }
    const row = await this.repository.assertFenceWithToken(
      {
        ownershipId: input.fence.ownershipId,
        organizationId: provenance.organizationId,
        occurrenceId: input.occurrenceId,
        ownerMode: 'LOCAL_SYSTEM_AUDIO',
        generation: input.fence.generation,
        localMeetingId: input.meetingId,
        leaseToken: input.fence.leaseToken,
      },
      now,
    );
    if (row.ownerInstallationIdSha256 !== provenance.installationIdSha256) {
      throw new Error('Capture ownership installation is stale');
    }
    return row;
  }

  async heartbeatLocal(input: {
    provenance: TrustedCaptureProvenance;
    occurrenceId: string;
    meetingId: string;
    fence: LocalCaptureFence;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    const provenance = await this.assertTrustedProvenance(input.provenance, now);
    if (provenance.surface !== 'DESKTOP')
      throw new Error('Local capture requires trusted DESKTOP provenance');
    return this.repository.heartbeat({
      organizationId: provenance.organizationId,
      occurrenceId: input.occurrenceId,
      ownerMode: 'LOCAL_SYSTEM_AUDIO',
      localMeetingId: input.meetingId,
      generation: input.fence.generation,
      leaseToken: input.fence.leaseToken,
      now,
    });
  }

  async releaseLocal(input: {
    provenance: TrustedCaptureProvenance;
    occurrenceId: string;
    meetingId: string;
    fence: LocalCaptureFence;
    terminalState: 'COMPLETED' | 'CANCELLED';
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    const provenance = await this.assertTrustedProvenance(input.provenance, now);
    return this.repository.finishRelease({
      organizationId: provenance.organizationId,
      occurrenceId: input.occurrenceId,
      ownerMode: 'LOCAL_SYSTEM_AUDIO',
      localMeetingId: input.meetingId,
      generation: input.fence.generation,
      leaseToken: input.fence.leaseToken,
      terminalState: input.terminalState,
      provenance,
      reason: 'MEETING_ENDED',
      now,
    });
  }

  async requestBotToLocalHandoff(input: {
    provenance: TrustedCaptureProvenance;
    occurrenceId: string;
    expectedGeneration: number;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    const provenance = await this.assertTrustedProvenance(input.provenance, now);
    if (provenance.surface !== 'DESKTOP') {
      throw new Error('BOT to local handoff requires trusted DESKTOP provenance');
    }
    const ownership = await this.repository.requestBotToLocalHandoff({
      organizationId: provenance.organizationId,
      occurrenceId: input.occurrenceId,
      expectedGeneration: input.expectedGeneration,
      provenance,
      now,
    });
    return {
      ownershipId: ownership.id,
      generation: ownership.generation,
      state: ownership.state,
      // The local quick-start must wait until the provider worker has used its
      // BOT token to finish release and moved this generation terminal.
      nextAction: 'WAIT_FOR_PROVIDER_TERMINAL_CONFIRMATION' as const,
    };
  }

  async finishLocalAudioEnd(input: {
    provenance: TrustedCaptureProvenance;
    occurrenceId: string;
    meetingId: string;
    fence: LocalCaptureFence;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    const provenance = await this.assertTrustedProvenance(input.provenance, now);
    if (provenance.surface !== 'DESKTOP') {
      throw new Error('Local capture requires trusted DESKTOP provenance');
    }
    const result = await this.repository.finishLocalAudioEnd({
      organizationId: provenance.organizationId,
      occurrenceId: input.occurrenceId,
      ownerMode: 'LOCAL_SYSTEM_AUDIO',
      localMeetingId: input.meetingId,
      generation: input.fence.generation,
      leaseToken: input.fence.leaseToken,
      provenance,
      now,
    });
    if (result.dispatchRequired) {
      await this.inngest?.dispatchMeetingProcessing({
        organizationId: provenance.organizationId,
        meetingId: input.meetingId,
        processingGeneration: result.processingGeneration,
      });
    }
    return result;
  }

  async claimAndActivateLocal<T>(input: {
    provenance: TrustedCaptureProvenance;
    occurrence: CaptureOccurrenceRequest;
    cohortKey: string;
    expectedGeneration: number;
    leaseToken: string;
    localMeetingId: string;
    readReplay: (tx: CaptureOwnershipTransaction) => Promise<T | null>;
    createLocalMeeting: (
      tx: CaptureOwnershipTransaction,
      occurrenceId: string,
    ) => Promise<{ meetingId: string; value: T }>;
    now?: Date;
  }): Promise<{
    decision: CaptureOwnershipDecision;
    ownershipId: string;
    generation: number;
    leaseExpiresAt: Date;
    value: T;
  } | null> {
    const now = input.now ?? new Date();
    const provenance = await this.assertTrustedProvenance(input.provenance, now);
    if (provenance.surface !== 'DESKTOP') {
      throw new Error('Local capture requires trusted DESKTOP provenance');
    }
    const decision = await this.resolveDecision({
      provenance,
      occurrence: input.occurrence,
      cohortKey: input.cohortKey,
    });
    if (!this.isEnforced(decision)) return null;
    if (decision.mode !== 'LOCAL_SYSTEM_AUDIO') {
      throw new Error('Local system audio is not selected for this occurrence');
    }
    const occurrence = await this.repository.resolveOccurrence({
      ...input.occurrence,
      organizationId: provenance.organizationId,
      desiredMode: decision.mode,
      decisionSource: decision.decisionSource,
      createdByUserId: provenance.userId,
    });
    const result = await this.repository.claimAndActivateLocal<T>({
      organizationId: provenance.organizationId,
      occurrenceId: occurrence.id,
      canonicalTargetSha256: occurrence.canonicalTargetSha256,
      expectedGeneration: input.expectedGeneration,
      leaseToken: input.leaseToken,
      provenance,
      reason:
        decision.decisionSource === 'LEGACY' ? 'LEGACY_COMPATIBILITY' : decision.decisionSource,
      decisionSource: decision.decisionSource,
      now,
      localMeetingId: input.localMeetingId,
      readReplay: input.readReplay,
      createLocalMeeting: input.createLocalMeeting,
    });
    return {
      decision,
      ownershipId: result.ownership.id,
      generation: result.ownership.generation,
      leaseExpiresAt: result.ownership.leaseExpiresAt!,
      value: result.value,
    };
  }
}
