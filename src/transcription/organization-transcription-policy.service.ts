import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WorkOS, type FeatureFlagsRuntimeClient } from '@workos-inc/node';
import type { XaiTranscriptionLanguage } from '../config/xai-transcription.config';

export interface OrganizationTranscriptionPolicy {
  provider: 'deepgram' | 'soniox';
  language?: XaiTranscriptionLanguage;
  languageHints?: string[];
  source: 'workos-feature-flag' | 'default';
}

@Injectable()
export class OrganizationTranscriptionPolicyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationTranscriptionPolicyService.name);
  private readonly persianFeatureFlagSlug: string | null;
  private readonly sonioxFeatureFlagSlug: string | null;
  private readonly organizationIdAliases: Readonly<Record<string, string>>;
  private readonly readyTimeoutMs: number;
  private readonly featureFlags: FeatureFlagsRuntimeClient | null;
  private readyPromise: Promise<boolean> | null = null;

  constructor(private readonly configService: ConfigService) {
    this.persianFeatureFlagSlug =
      this.configService.get<string>('XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG')?.trim() || null;
    this.sonioxFeatureFlagSlug =
      this.configService.get<string>('SONIOX_TRANSCRIPTION_FEATURE_FLAG_SLUG')?.trim() || null;
    this.organizationIdAliases = this.parseOrganizationIdAliases(
      this.configService.get<string>('WORKOS_ORGANIZATION_ID_ALIASES_JSON'),
    );
    this.readyTimeoutMs =
      this.configService.get<number>('WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS') ?? 5000;

    const workosApiKey = this.configService.get<string>('WORKOS_API_KEY')?.trim();
    if (!workosApiKey || (!this.persianFeatureFlagSlug && !this.sonioxFeatureFlagSlug)) {
      this.featureFlags = null;
      this.logger.log(
        'Organization transcription flags are disabled because WorkOS configuration is incomplete; using multilingual Deepgram',
      );
      return;
    }

    const workos = new WorkOS(workosApiKey);
    this.featureFlags = workos.featureFlags.createRuntimeClient();
    this.featureFlags.on('error', (error) => {
      this.logger.warn(
        `WorkOS feature flag sync failed; Persian routing remains fail-closed to multilingual Deepgram: ${error.message}`,
      );
    });
    this.featureFlags.on('failed', (error) => {
      this.logger.error(`WorkOS feature flag client stopped: ${error.message}`);
    });
    this.featureFlags.on('change', ({ key }) => {
      if (key === this.persianFeatureFlagSlug || key === this.sonioxFeatureFlagSlug) {
        this.logger.log(`WorkOS feature flag ${key} changed`);
      }
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.featureFlags) return;
    const ready = await this.ensureFeatureFlagsReady();
    if (ready) {
      this.logger.log('WorkOS transcription feature flag client ready');
    }
  }

  onModuleDestroy(): void {
    this.featureFlags?.close();
  }

  async resolve(organizationId: string): Promise<OrganizationTranscriptionPolicy> {
    if (!this.featureFlags) {
      return { provider: 'deepgram', source: 'default' };
    }

    const ready = await this.ensureFeatureFlagsReady();
    if (!ready) {
      return { provider: 'deepgram', source: 'default' };
    }

    try {
      const workosOrganizationId = this.organizationIdAliases[organizationId] ?? organizationId;
      const context = { organizationId: workosOrganizationId };
      const sonioxEnabled = this.sonioxFeatureFlagSlug
        ? this.featureFlags.isEnabled(this.sonioxFeatureFlagSlug, context, false)
        : false;
      if (sonioxEnabled) {
        return {
          provider: 'soniox',
          languageHints: ['fa', 'en'],
          source: 'workos-feature-flag',
        };
      }

      const persianEnabled = this.persianFeatureFlagSlug
        ? this.featureFlags.isEnabled(this.persianFeatureFlagSlug, context, false)
        : false;
      return persianEnabled
        ? { provider: 'deepgram', language: 'fa', source: 'workos-feature-flag' }
        : { provider: 'deepgram', source: 'default' };
    } catch (error) {
      this.logger.warn(
        `WorkOS feature flag evaluation failed; using Deepgram: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { provider: 'deepgram', source: 'default' };
    }
  }

  /**
   * Organizations on Soniox or Persian Deepgram meet in Persian, so their
   * meeting overviews are written in Persian too. Null means English.
   */
  async overviewLanguage(organizationId: string): Promise<'fa' | null> {
    const policy = await this.resolve(organizationId);
    return policy.provider === 'soniox' || policy.language === 'fa' ? 'fa' : null;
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

  private parseOrganizationIdAliases(value: string | undefined): Readonly<Record<string, string>> {
    if (!value?.trim()) return {};
    try {
      const parsed: unknown = JSON.parse(value);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('expected a JSON object');
      }
      return Object.fromEntries(
        Object.entries(parsed).flatMap(([source, target]) =>
          source.trim() && typeof target === 'string' && target.trim()
            ? [[source.trim(), target.trim()]]
            : [],
        ),
      );
    } catch (error) {
      this.logger.warn(
        `Ignoring invalid WorkOS organization aliases: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {};
    }
  }
}
