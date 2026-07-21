import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WorkOS, type FeatureFlagsRuntimeClient } from '@workos-inc/node';
import {
  parseXaiOrganizationLanguages,
  type XaiTranscriptionLanguage,
} from '../config/xai-transcription.config';

export interface OrganizationTranscriptionPolicy {
  provider: 'deepgram' | 'xai';
  language?: XaiTranscriptionLanguage;
  source: 'service-wide' | 'workos-feature-flag' | 'default';
}

@Injectable()
export class OrganizationTranscriptionPolicyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationTranscriptionPolicyService.name);
  private readonly serviceWideProvider: 'deepgram' | 'xai';
  private readonly featureFlagSlug: string | null;
  private readonly readyTimeoutMs: number;
  private readonly defaultLanguage?: XaiTranscriptionLanguage;
  private readonly organizationLanguages: Readonly<Record<string, XaiTranscriptionLanguage>>;
  private readonly featureFlags: FeatureFlagsRuntimeClient | null;
  private readyPromise: Promise<boolean> | null = null;

  constructor(private readonly configService: ConfigService) {
    this.serviceWideProvider =
      this.configService.get<'deepgram' | 'xai'>('TRANSCRIPTION_PROVIDER') ?? 'deepgram';
    this.featureFlagSlug =
      this.configService.get<string>('XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG')?.trim() || null;
    this.readyTimeoutMs =
      this.configService.get<number>('WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS') ?? 5000;
    this.defaultLanguage = this.configService.get<XaiTranscriptionLanguage>(
      'XAI_TRANSCRIPTION_DEFAULT_LANGUAGE',
    );
    this.organizationLanguages = parseXaiOrganizationLanguages(
      this.configService.get<string>('XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES'),
    );

    const workosApiKey = this.configService.get<string>('WORKOS_API_KEY')?.trim();
    if (!workosApiKey || !this.featureFlagSlug) {
      this.featureFlags = null;
      if (this.serviceWideProvider !== 'xai') {
        this.logger.log(
          'Organization-targeted xAI transcription is disabled because WorkOS feature flag configuration is incomplete',
        );
      }
      return;
    }

    const workos = new WorkOS(workosApiKey);
    this.featureFlags = workos.featureFlags.createRuntimeClient();
    this.featureFlags.on('error', (error) => {
      this.logger.warn(
        `WorkOS feature flag sync failed; xAI rollout remains fail-closed: ${error.message}`,
      );
    });
    this.featureFlags.on('failed', (error) => {
      this.logger.error(`WorkOS feature flag client stopped: ${error.message}`);
    });
    this.featureFlags.on('change', ({ key }) => {
      if (key === this.featureFlagSlug) {
        this.logger.log(`WorkOS feature flag ${key} changed`);
      }
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.featureFlags) return;
    const ready = await this.ensureFeatureFlagsReady();
    if (ready) {
      this.logger.log(`WorkOS feature flag client ready for ${this.featureFlagSlug}`);
    }
  }

  onModuleDestroy(): void {
    this.featureFlags?.close();
  }

  async resolve(organizationId: string): Promise<OrganizationTranscriptionPolicy> {
    const language = this.organizationLanguages[organizationId] ?? this.defaultLanguage;

    // Preserve the existing explicit whole-service switch for emergency or
    // test environments. Production normally stays on deepgram and uses the
    // WorkOS organization flag below.
    if (this.serviceWideProvider === 'xai') {
      return { provider: 'xai', language, source: 'service-wide' };
    }

    if (!this.featureFlags || !this.featureFlagSlug) {
      return { provider: 'deepgram', source: 'default' };
    }

    const ready = await this.ensureFeatureFlagsReady();
    if (!ready) {
      return { provider: 'deepgram', source: 'default' };
    }

    const enabled = this.featureFlags.isEnabled(this.featureFlagSlug, { organizationId }, false);
    // xAI STT accepts `language=fa`, but documents it as formatting-only. For
    // WorkOS-targeted Persian organizations, use Deepgram's monolingual
    // Nova-3 Farsi model so the recognition language is actually constrained.
    if (enabled && language === 'fa') {
      return { provider: 'deepgram', language, source: 'workos-feature-flag' };
    }
    return enabled
      ? { provider: 'xai', language, source: 'workos-feature-flag' }
      : { provider: 'deepgram', source: 'default' };
  }

  private ensureFeatureFlagsReady(): Promise<boolean> {
    if (!this.featureFlags) return Promise.resolve(false);
    if (this.readyPromise) return this.readyPromise;

    const pending = this.featureFlags
      .waitUntilReady({ timeoutMs: this.readyTimeoutMs })
      .then(() => true)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Unknown WorkOS readiness error';
        this.logger.warn(`WorkOS feature flags unavailable; using Deepgram: ${message}`);
        return false;
      })
      .then((ready) => {
        if (!ready) this.readyPromise = null;
        return ready;
      });
    this.readyPromise = pending;
    return pending;
  }
}
