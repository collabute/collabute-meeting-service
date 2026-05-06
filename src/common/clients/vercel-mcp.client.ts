import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const TIMEOUT = 20_000;
const PREVIEW_FETCH_TIMEOUT = 15_000;
const DEFAULT_VERCEL_API_BASE = 'https://api.vercel.com';
const MAX_PREVIEW_RESPONSE_BYTES = 100_000;
const MAX_PREVIEW_CONTENT_CHARS = 50_000;
const MAX_PREVIEW_REDIRECTS = 3;

export interface VercelToolContext {
  organizationId: string;
}

export interface VercelMcpConnectionOrg {
  organizationId: string;
  installedBy: string | null;
  installedAt: string | null;
  accountName?: string;
}

export interface VercelBillingChargeRow {
  date: string;
  service: string;
  projectId?: string;
  projectName?: string;
  teamId?: string;
  amount: number;
  currency: string;
  quantity?: number;
  unit?: string;
  raw: Record<string, unknown>;
}

@Injectable()
export class VercelMcpClient {
  private readonly logger = new Logger(VercelMcpClient.name);
  private readonly apiBaseUrl: string;
  private readonly gatewayUrl: string | undefined;
  private readonly internalServiceKey: string | undefined;
  private readonly defaultTeamByOrg = new Map<string, string>();

  private readonly allowedTools = new Set<string>([
    'list_teams',
    'list_projects',
    'get_project',
    'list_deployments',
    'get_deployment',
    'get_deployment_build_logs',
    'get_runtime_logs',
    'get_billing_charges',
    'get_access_to_vercel_url',
    'web_fetch_vercel_url',
  ]);

  constructor(private readonly configService: ConfigService) {
    // Keep backwards compatibility with VERCEL_MCP_BASE_URL while defaulting
    // to REST API base, since this client now talks to Vercel REST endpoints.
    this.apiBaseUrl = this.normalizeBaseUrl(
      this.configService.get<string>('VERCEL_REST_BASE_URL') ??
        this.configService.get<string>('VERCEL_MCP_BASE_URL') ??
        DEFAULT_VERCEL_API_BASE,
    );
    this.gatewayUrl = this.configService.get<string>('API_GATEWAY_URL');
    this.internalServiceKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
  }

  async getConnectionStatus(
    ctx: VercelToolContext,
  ): Promise<{ isConnected: boolean; defaultTeamId?: string }> {
    if (!this.gatewayUrl || !this.internalServiceKey) {
      return { isConnected: false };
    }

    try {
      const response = await fetch(`${this.gatewayUrl}/internal/vercel/status`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalServiceKey,
          'x-organization-id': ctx.organizationId,
        },
      });

      if (!response.ok) return { isConnected: false };
      const data = (await response.json()) as {
        isConnected?: boolean;
        defaultTeamId?: string;
      };

      const defaultTeamId = this.safeString(data.defaultTeamId);
      if (defaultTeamId) {
        this.defaultTeamByOrg.set(ctx.organizationId, defaultTeamId);
      }
      return {
        isConnected: data.isConnected === true,
        defaultTeamId: defaultTeamId ?? undefined,
      };
    } catch {
      return { isConnected: false };
    }
  }

  async listConnectedOrganizations(): Promise<VercelMcpConnectionOrg[]> {
    if (!this.gatewayUrl || !this.internalServiceKey) {
      return [];
    }

    try {
      const response = await fetch(`${this.gatewayUrl}/internal/vercel/connections`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalServiceKey,
        },
      });

      if (!response.ok) {
        return [];
      }

      const data = (await response.json()) as {
        organizations?: Array<{
          organizationId: string;
          installedBy: string | null;
          installedAt: string | Date | null;
          accountName?: string;
        }>;
      };

      return (data.organizations ?? []).map((org) => ({
        organizationId: org.organizationId,
        installedBy: org.installedBy,
        installedAt:
          org.installedAt instanceof Date ? org.installedAt.toISOString() : org.installedAt,
        accountName: org.accountName,
      }));
    } catch (error) {
      this.logger.warn(`Failed to list connected Vercel orgs: ${String(error)}`);
      return [];
    }
  }

  async listTeams(ctx: VercelToolContext): Promise<unknown> {
    this.assertToolAllowed('list_teams');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const userPayload = await this.requestJson(token, '/v2/user').catch(() => ({}));
    let teamsPayload: unknown = { teams: [] };
    try {
      teamsPayload = await this.requestJson(token, '/v2/teams');
    } catch (error) {
      const message = String(error);
      if (message.includes('Vercel REST 403')) {
        this.logger.warn(
          'Vercel team listing forbidden for current token; falling back to personal account scope.',
        );
      } else {
        throw error;
      }
    }

    const teams = this.extractList(teamsPayload, ['teams', 'data', 'items']).map((team) => ({
      id: this.safeString(team.id) ?? this.safeString(team.slug) ?? '',
      name: this.safeString(team.name) ?? this.safeString(team.slug) ?? 'Unnamed team',
      slug: this.safeString(team.slug) ?? null,
    }));

    const userRecord = this.asRecord(userPayload) ?? {};
    const personalName =
      this.safeString(userRecord.name) ??
      this.safeString(userRecord.username) ??
      this.safeString(userRecord.email) ??
      'Personal account';

    return {
      teams: [
        {
          id: 'personal',
          name: personalName,
          slug: 'personal',
        },
        ...teams,
      ],
    };
  }

  async listProjects(ctx: VercelToolContext, input: { teamId?: string }): Promise<unknown> {
    this.assertToolAllowed('list_projects');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const query = new URLSearchParams();
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, input.teamId);
    this.appendTeamScope(query, resolvedTeamId);

    const payload = await this.requestJson(token, '/v10/projects', query);
    return this.asRecord(payload) ?? { projects: [] };
  }

  async getProject(
    ctx: VercelToolContext,
    input: { projectId: string; teamId?: string },
  ): Promise<unknown> {
    this.assertToolAllowed('get_project');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const query = new URLSearchParams();
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, input.teamId);
    this.appendTeamScope(query, resolvedTeamId);

    const project = await this.requestJson(
      token,
      `/v9/projects/${encodeURIComponent(input.projectId)}`,
      query,
    );

    const domains = await this.requestJson(
      token,
      `/v9/projects/${encodeURIComponent(input.projectId)}/domains`,
      query,
    ).catch(() => ({}));

    const projectRecord = this.asRecord(project) ?? {};
    const domainList = this.extractList(domains, ['domains', 'data', 'items']);

    return {
      project: {
        ...projectRecord,
        domains: domainList,
      },
    };
  }

  async listDeployments(
    ctx: VercelToolContext,
    input: {
      projectId: string;
      teamId?: string;
      since?: number;
      until?: number;
    },
  ): Promise<unknown> {
    this.assertToolAllowed('list_deployments');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const query = new URLSearchParams();
    query.set('projectId', input.projectId);
    query.set('limit', '20');
    if (typeof input.since === 'number' && Number.isFinite(input.since)) {
      query.set('since', String(Math.floor(input.since)));
    }
    if (typeof input.until === 'number' && Number.isFinite(input.until)) {
      query.set('until', String(Math.floor(input.until)));
    }
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, input.teamId);
    this.appendTeamScope(query, resolvedTeamId);

    const payload = await this.requestJson(token, '/v6/deployments', query);
    return this.asRecord(payload) ?? { deployments: [] };
  }

  async getDeployment(
    ctx: VercelToolContext,
    input: { idOrUrl: string; teamId?: string },
  ): Promise<unknown> {
    this.assertToolAllowed('get_deployment');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const query = new URLSearchParams();
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, input.teamId);
    this.appendTeamScope(query, resolvedTeamId);

    const payload = await this.requestJson(
      token,
      `/v13/deployments/${encodeURIComponent(input.idOrUrl)}`,
      query,
    );

    return { deployment: this.asRecord(payload) ?? {} };
  }

  async getDeploymentBuildLogs(
    ctx: VercelToolContext,
    input: { idOrUrl: string; teamId?: string; limit?: number },
  ): Promise<unknown> {
    this.assertToolAllowed('get_deployment_build_logs');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const query = new URLSearchParams();
    query.set('builds', '1');
    query.set('direction', 'backward');
    query.set('limit', String(input.limit ?? 150));
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, input.teamId);
    this.appendTeamScope(query, resolvedTeamId);

    const payload = await this.requestJson(
      token,
      `/v3/deployments/${encodeURIComponent(input.idOrUrl)}/events`,
      query,
    );

    const lines = this.extractBuildEventLines(payload);
    return {
      logs: lines.map((line) => ({ text: line })),
    };
  }

  async getRuntimeLogs(
    ctx: VercelToolContext,
    input: {
      projectId: string;
      teamId?: string;
      deploymentId?: string;
      environment?: string;
      level?: string[];
      statusCode?: string;
      source?: string[];
      since?: string;
      until?: string;
      limit?: number;
      query?: string;
      requestId?: string;
    },
  ): Promise<unknown> {
    this.assertToolAllowed('get_runtime_logs');

    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const limit = Math.min(Math.max(input.limit ?? 200, 1), 1000);
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, input.teamId);
    const deploymentIds = await this.resolveDeploymentIds(
      token,
      { ...input, teamId: resolvedTeamId },
      limit,
    );

    let collected: Array<Record<string, unknown>> = [];
    for (const deploymentId of deploymentIds) {
      if (collected.length >= limit) break;

      try {
        const entries = await this.fetchRuntimeLogsForDeployment(token, {
          projectId: input.projectId,
          teamId: resolvedTeamId,
          deploymentId,
          maxRows: Math.max(50, limit),
        });

        const normalized = entries.map((entry) => this.normalizeRuntimeEntry(entry, deploymentId));
        collected = collected.concat(normalized);
      } catch (error) {
        this.logger.warn(
          `Failed fetching runtime logs for deployment ${deploymentId}: ${String(error)}`,
        );
      }
    }

    const filtered = this.filterRuntimeEntries(collected, input).slice(0, limit);
    return { entries: filtered };
  }

  async getBillingCharges(
    ctx: VercelToolContext,
    input: {
      teamId?: string;
      from: string;
      to: string;
      limit?: number;
    },
  ): Promise<{
    rows: VercelBillingChargeRow[];
    totals: Array<{ currency: string; amount: number }>;
    meta: {
      from: string;
      to: string;
      rowCount: number;
      parseErrors: number;
    };
  }> {
    this.assertToolAllowed('get_billing_charges');
    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    const explicitTeamId = input.teamId?.trim();
    const resolvedTeamId = await this.resolveTeamId(ctx.organizationId, explicitTeamId);
    const buildBillingQuery = (teamId?: string): URLSearchParams => {
      const query = new URLSearchParams();
      query.set('from', input.from);
      query.set('to', input.to);
      this.appendTeamScope(query, teamId);
      return query;
    };

    const parseBillingResponse = async (response: Response) => {
      const payloadText = await response.text();
      const { records, parseErrors } = this.parseJsonLinesResponse(payloadText);
      const normalizedRows = records
        .map((record) => this.normalizeBillingChargeRow(record))
        .filter((row): row is VercelBillingChargeRow => row !== null);

      const limit = Math.min(Math.max(input.limit ?? 5000, 1), 20_000);
      const rows = normalizedRows.slice(0, limit);
      const totals = this.computeBillingTotals(rows);

      return {
        rows,
        totals,
        meta: {
          from: input.from,
          to: input.to,
          rowCount: rows.length,
          parseErrors,
        },
      };
    };

    let response: Response;
    try {
      response = await this.request(
        token,
        '/v1/billing/charges',
        buildBillingQuery(resolvedTeamId),
        {
          headers: {
            'Accept-Encoding': 'gzip',
          },
        },
      );
    } catch (error) {
      const message = String(error);
      const isUsageNotFound404 =
        message.includes('Vercel REST 404') && /usage\s+not\s+found/i.test(message);

      if (isUsageNotFound404) {
        // If team was implicitly inferred, retry in personal scope before returning empty.
        if (!explicitTeamId && resolvedTeamId && resolvedTeamId !== 'personal') {
          try {
            response = await this.request(
              token,
              '/v1/billing/charges',
              buildBillingQuery(undefined),
              {
                headers: {
                  'Accept-Encoding': 'gzip',
                },
              },
            );
            return parseBillingResponse(response);
          } catch (retryError) {
            const retryMessage = String(retryError);
            if (
              retryMessage.includes('Vercel REST 404') &&
              /usage\s+not\s+found/i.test(retryMessage)
            ) {
              return {
                rows: [],
                totals: [],
                meta: {
                  from: input.from,
                  to: input.to,
                  rowCount: 0,
                  parseErrors: 0,
                },
              };
            }
            throw retryError;
          }
        }

        return {
          rows: [],
          totals: [],
          meta: {
            from: input.from,
            to: input.to,
            rowCount: 0,
            parseErrors: 0,
          },
        };
      }

      if (message.includes('Vercel REST 401') || message.includes('Vercel REST 403')) {
        throw new Error(
          'Vercel billing scope missing or token invalid; reconnect the Vercel integration with billing read access.',
        );
      }
      if (message.includes('Vercel REST 422')) {
        throw new Error(
          'Invalid billing date range. Vercel billing supports up to 1-year windows with daily granularity.',
        );
      }
      throw error;
    }
    return parseBillingResponse(response);
  }

  async getAccessToVercelUrl(ctx: VercelToolContext, input: { url: string }): Promise<unknown> {
    this.assertToolAllowed('get_access_to_vercel_url');
    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');
    void input;

    throw new Error(
      'Generating temporary access links for protected preview URLs is not available via Vercel REST API in this integration path.',
    );
  }

  async webFetchVercelUrl(ctx: VercelToolContext, input: { url: string }): Promise<unknown> {
    this.assertToolAllowed('web_fetch_vercel_url');
    const token = await this.getAccessToken(ctx.organizationId);
    if (!token) throw new Error('Vercel is not connected');

    let targetUrl = await this.validatePreviewFetchUrl(input.url);
    try {
      let response: Response | null = null;
      for (let redirectCount = 0; redirectCount <= MAX_PREVIEW_REDIRECTS; redirectCount++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), PREVIEW_FETCH_TIMEOUT);
        try {
          response = await fetch(targetUrl.toString(), {
            method: 'GET',
            headers: {
              Accept: 'text/html, application/json;q=0.9, */*;q=0.5',
              'User-Agent': 'Collabute-Vercel-Integration/1.0',
            },
            redirect: 'manual',
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeoutId);
        }

        if (![301, 302, 303, 307, 308].includes(response.status)) {
          break;
        }
        const location = response.headers.get('location');
        if (!location) break;
        targetUrl = await this.validatePreviewFetchUrl(new URL(location, targetUrl).toString());
      }

      if (!response) throw new Error('No response from Vercel URL');

      const text = await this.readCappedResponse(response);
      return {
        url: targetUrl.toString(),
        statusCode: response.status,
        content: text.slice(0, MAX_PREVIEW_CONTENT_CHARS),
      };
    } catch (error) {
      this.logger.warn(`Blocked or failed Vercel web fetch for ${input.url}: ${String(error)}`);
      throw error;
    }
  }

  private async validatePreviewFetchUrl(input: string): Promise<URL> {
    const url = new URL(input);
    if (url.protocol !== 'https:') {
      throw new Error('Only HTTPS Vercel preview URLs can be fetched');
    }
    if (!this.isAllowedVercelHost(url.hostname)) {
      throw new Error('Only Vercel deployment domains can be fetched');
    }
    const addresses = await lookup(url.hostname, { all: true, verbatim: false });
    if (addresses.length === 0 || addresses.some((entry) => this.isBlockedAddress(entry.address))) {
      throw new Error('Vercel preview URL resolved to a blocked address');
    }
    return url;
  }

  private isAllowedVercelHost(hostname: string): boolean {
    const normalized = hostname.toLowerCase();
    return (
      normalized === 'vercel.app' ||
      normalized.endsWith('.vercel.app') ||
      normalized === 'vercel.sh' ||
      normalized.endsWith('.vercel.sh')
    );
  }

  private isBlockedAddress(address: string): boolean {
    const family = isIP(address);
    if (family === 4) {
      const parts = address.split('.').map(Number);
      const [a, b] = parts;
      return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        a >= 224
      );
    }
    if (family === 6) {
      const normalized = address.toLowerCase();
      return (
        normalized === '::1' ||
        normalized === '::' ||
        normalized.startsWith('fc') ||
        normalized.startsWith('fd') ||
        normalized.startsWith('fe80:')
      );
    }
    return true;
  }

  private async readCappedResponse(response: Response): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < MAX_PREVIEW_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = MAX_PREVIEW_RESPONSE_BYTES - total;
      chunks.push(value.byteLength > remaining ? value.slice(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }

  private async getAccessToken(organizationId: string): Promise<string | null> {
    if (!this.gatewayUrl || !this.internalServiceKey) {
      return null;
    }

    try {
      const response = await fetch(`${this.gatewayUrl}/internal/vercel/access-token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalServiceKey,
          'x-organization-id': organizationId,
        },
        body: JSON.stringify({ organizationId }),
      });

      if (!response.ok) {
        return null;
      }

      const data = (await response.json()) as {
        accessToken: string | null;
        error?: string;
      };

      return data.accessToken;
    } catch {
      return null;
    }
  }

  private assertToolAllowed(toolName: string): void {
    if (!this.allowedTools.has(toolName)) {
      throw new Error(`Tool not allowed in V1 scope: ${toolName}`);
    }
  }

  private async request(
    token: string,
    path: string,
    query?: URLSearchParams,
    options?: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const url = new URL(path, this.apiBaseUrl);
      if (query) {
        for (const [key, value] of query.entries()) {
          url.searchParams.set(key, value);
        }
      }

      const response = await fetch(url.toString(), {
        method: options?.method ?? 'GET',
        ...options,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json, application/stream+json, text/event-stream',
          'Content-Type': 'application/json',
          ...(options?.headers ?? {}),
        },
        body: options?.body,
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => 'Unknown Vercel API error');
        throw new Error(`Vercel REST ${response.status}: ${bodyText}`);
      }

      return response;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async requestJson(
    token: string,
    path: string,
    query?: URLSearchParams,
  ): Promise<unknown> {
    const response = await this.request(token, path, query);
    const contentType = response.headers.get('content-type') ?? '';
    if (
      contentType.includes('application/stream+json') ||
      contentType.includes('text/event-stream')
    ) {
      const text = await response.text();
      const streamRecords = this.parseStreamJson(text);
      if (streamRecords.length === 1) {
        return streamRecords[0];
      }
      return streamRecords;
    }
    return (await response.json()) as unknown;
  }

  private parseStreamJson(raw: string): Array<Record<string, unknown>> {
    const records: Array<Record<string, unknown>> = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === '[DONE]') continue;

      const payload = trimmed.startsWith('data:') ? trimmed.slice('data:'.length).trim() : trimmed;
      if (!payload || payload === '[DONE]') continue;

      try {
        const parsed = JSON.parse(payload) as unknown;
        if (parsed && typeof parsed === 'object') {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // ignore non-JSON stream chunks
      }
    }
    return records;
  }

  private parseJsonLinesResponse(raw: string): {
    records: Array<Record<string, unknown>>;
    parseErrors: number;
  } {
    const records: Array<Record<string, unknown>> = [];
    let parseErrors = 0;

    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === '[DONE]') continue;

      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object') {
          records.push(parsed as Record<string, unknown>);
        } else {
          parseErrors += 1;
        }
      } catch {
        parseErrors += 1;
      }
    }

    return { records, parseErrors };
  }

  private async resolveDeploymentIds(
    token: string,
    input: {
      projectId: string;
      teamId?: string;
      deploymentId?: string;
      environment?: string;
      since?: string;
      until?: string;
      limit?: number;
    },
    limit: number,
  ): Promise<string[]> {
    if (input.deploymentId) {
      const resolved = await this.resolveDeploymentId(token, input.deploymentId, input.teamId);
      return resolved ? [resolved] : [];
    }

    const since = this.parseTimeBoundary(input.since);
    const until = this.parseTimeBoundary(input.until);

    const query = new URLSearchParams();
    query.set('projectId', input.projectId);
    query.set('limit', String(Math.min(Math.max(limit, 10), 50)));
    if (since !== null) query.set('since', String(since));
    if (until !== null) query.set('until', String(until));
    if (input.environment === 'production' || input.environment === 'preview') {
      query.set('target', input.environment);
    }
    this.appendTeamScope(query, input.teamId);

    const deploymentsPayload = await this.requestJson(token, '/v6/deployments', query);
    const deployments = this.extractList(deploymentsPayload, ['deployments', 'data', 'items']);

    return deployments
      .map((deployment) => this.safeString(deployment.uid) ?? this.safeString(deployment.id))
      .filter((value): value is string => Boolean(value));
  }

  private async resolveDeploymentId(
    token: string,
    idOrUrl: string,
    teamId?: string,
  ): Promise<string | null> {
    if (idOrUrl.startsWith('dpl_')) {
      return idOrUrl;
    }

    const query = new URLSearchParams();
    this.appendTeamScope(query, teamId);

    const payload = await this.requestJson(
      token,
      `/v13/deployments/${encodeURIComponent(idOrUrl)}`,
      query,
    );
    const record = this.asRecord(payload) ?? {};
    return this.safeString(record.uid) ?? this.safeString(record.id);
  }

  private async fetchRuntimeLogsForDeployment(
    token: string,
    input: {
      projectId: string;
      teamId?: string;
      deploymentId: string;
      maxRows: number;
    },
  ): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams();
    query.set('limit', String(Math.min(Math.max(input.maxRows, 1), 1000)));
    this.appendTeamScope(query, input.teamId);

    const response = await this.request(
      token,
      `/v1/projects/${encodeURIComponent(input.projectId)}/deployments/${encodeURIComponent(input.deploymentId)}/runtime-logs`,
      query,
    );

    const contentType = response.headers.get('content-type') ?? '';
    if (
      contentType.includes('application/stream+json') ||
      contentType.includes('text/event-stream')
    ) {
      const text = await response.text();
      return this.parseStreamJson(text);
    }

    const jsonPayload = (await response.json()) as unknown;
    return this.extractList(jsonPayload, ['logs', 'entries', 'items', 'data']);
  }

  private normalizeRuntimeEntry(
    record: Record<string, unknown>,
    deploymentId: string,
  ): Record<string, unknown> {
    const message =
      this.safeString(record.message) ??
      this.safeString(record.text) ??
      this.safeString(record.content) ??
      '';

    const statusCode =
      this.safeString(record.responseStatusCode) ??
      this.safeString(record.statusCode) ??
      this.safeString(record.status_code);

    const requestId =
      this.safeString(record.requestId) ??
      this.safeString(record.request_id) ??
      this.safeString(record.rowId) ??
      null;

    const source =
      this.safeString(record.source) ??
      this.safeString(record.runtime) ??
      this.safeString(record.deploymentTarget) ??
      null;

    const level =
      this.safeString(record.level)?.toLowerCase() ??
      (statusCode && /^5\d\d$/.test(statusCode) ? 'error' : 'info');

    const timestamp =
      this.safeIsoTimestamp(record.timestampInMs) ??
      this.safeIsoTimestamp(record.timestamp) ??
      this.safeIsoTimestamp(record.createdAt) ??
      this.safeIsoTimestamp(record.created_at);

    return {
      deploymentId,
      message,
      statusCode,
      requestId,
      source,
      level,
      timestamp,
    };
  }

  private filterRuntimeEntries(
    entries: Array<Record<string, unknown>>,
    input: {
      level?: string[];
      statusCode?: string;
      source?: string[];
      since?: string;
      until?: string;
      query?: string;
      requestId?: string;
    },
  ): Array<Record<string, unknown>> {
    const levelSet = new Set((input.level ?? []).map((value) => value.toLowerCase()));
    const sourceSet = new Set((input.source ?? []).map((value) => value.toLowerCase()));
    const since = this.parseTimeBoundary(input.since);
    const until = this.parseTimeBoundary(input.until);
    const query = input.query?.toLowerCase().trim();
    const requestId = input.requestId?.toLowerCase().trim();

    return entries
      .filter((entry) => {
        const message = this.safeString(entry.message)?.toLowerCase() ?? '';
        const level = this.safeString(entry.level)?.toLowerCase() ?? 'info';
        const source = this.safeString(entry.source)?.toLowerCase() ?? '';
        const statusCode = this.safeString(entry.statusCode);
        const entryRequestId = this.safeString(entry.requestId)?.toLowerCase() ?? '';
        const timestamp = this.parseTimestamp(this.safeString(entry.timestamp));

        if (levelSet.size > 0 && !levelSet.has(level)) return false;
        if (sourceSet.size > 0 && !sourceSet.has(source)) return false;
        if (input.statusCode && !this.matchesStatusCode(statusCode, input.statusCode)) return false;
        if (query && !message.includes(query)) return false;
        if (requestId && !entryRequestId.includes(requestId)) return false;
        if (since !== null && timestamp !== null && timestamp < since) return false;
        if (until !== null && timestamp !== null && timestamp > until) return false;
        return Boolean(message);
      })
      .sort((a, b) => {
        const aTs = this.parseTimestamp(this.safeString(a.timestamp)) ?? 0;
        const bTs = this.parseTimestamp(this.safeString(b.timestamp)) ?? 0;
        return bTs - aTs;
      });
  }

  private extractBuildEventLines(input: unknown): string[] {
    const events = this.extractList(input, ['events', 'logs', 'entries', 'items', 'data']);
    const lines: string[] = [];

    for (const event of events) {
      const payload = this.asRecord(event.payload);
      const direct =
        this.safeString(event.text) ??
        this.safeString(event.message) ??
        this.safeString(event.line) ??
        this.safeString(event.info);
      const fromPayload =
        (payload &&
          (this.safeString(payload.text) ??
            this.safeString(payload.message) ??
            this.safeString(payload.line) ??
            this.safeString(payload.name))) ||
        null;

      const resolved = direct ?? fromPayload;
      if (resolved) {
        lines.push(resolved);
      } else {
        const fallback = JSON.stringify(event);
        if (fallback && fallback !== '{}') {
          lines.push(fallback);
        }
      }
    }

    return lines;
  }

  private normalizeBillingChargeRow(
    record: Record<string, unknown>,
  ): VercelBillingChargeRow | null {
    const dateCandidate =
      this.safeString(record.date) ??
      this.safeString(record.usageDate) ??
      this.safeString(record.chargeDate) ??
      this.safeString(record.chargePeriodStart) ??
      this.safeString(record.usageStartTime) ??
      this.safeString(record.usageEndTime);

    const serviceCandidate =
      this.safeString(record.service) ??
      this.safeString(record.serviceName) ??
      this.safeString(record.product) ??
      this.safeString(record.category) ??
      this.safeString(record['lineItem/UsageType']) ??
      this.safeString(record['lineItem/ProductCode']);

    const amount =
      this.safeNumber(record.amount) ??
      this.safeNumber(record.cost) ??
      this.safeNumber(record.billedCost) ??
      this.safeNumber(record.effectiveCost) ??
      this.safeNumber(record.listCost) ??
      this.safeNumber(record['cost/amount']) ??
      this.safeNumber(record['pricing/publicOnDemandCost']) ??
      0;

    const currency =
      this.safeString(record.currency) ??
      this.safeString(record.currencyCode) ??
      this.safeString(record['cost/currency']) ??
      'USD';

    const projectId =
      this.safeString(record.projectId) ??
      this.safeString(record.resourceId) ??
      this.safeString(record['resource/id']) ??
      undefined;

    const projectName =
      this.safeString(record.projectName) ??
      this.safeString(record.project) ??
      this.safeString(record['resource/name']) ??
      undefined;

    const teamId =
      this.safeString(record.teamId) ??
      this.safeString(record.accountId) ??
      this.safeString(record['billingAccount/id']) ??
      undefined;

    const quantity =
      this.safeNumber(record.quantity) ??
      this.safeNumber(record.usageAmount) ??
      this.safeNumber(record['usage/amount']) ??
      undefined;

    const unit =
      this.safeString(record.unit) ??
      this.safeString(record.usageUnit) ??
      this.safeString(record['usage/unit']) ??
      undefined;

    const date = this.normalizeBillingDate(dateCandidate);
    const service = serviceCandidate?.trim() || 'Unknown service';
    if (!date) return null;

    return {
      date,
      service,
      projectId,
      projectName,
      teamId,
      amount,
      currency: currency.toUpperCase(),
      quantity,
      unit,
      raw: record,
    };
  }

  private normalizeBillingDate(value: string | null): string | null {
    if (!value) return null;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString().slice(0, 10);
  }

  private computeBillingTotals(
    rows: VercelBillingChargeRow[],
  ): Array<{ currency: string; amount: number }> {
    const totals = new Map<string, number>();
    for (const row of rows) {
      const currency = row.currency || 'USD';
      totals.set(currency, (totals.get(currency) ?? 0) + row.amount);
    }

    return [...totals.entries()]
      .map(([currency, amount]) => ({ currency, amount }))
      .sort((a, b) => b.amount - a.amount);
  }

  private extractList(input: unknown, keys: string[]): Array<Record<string, unknown>> {
    if (Array.isArray(input)) {
      return input.filter(
        (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object',
      );
    }

    const record = this.asRecord(input);
    if (!record) return [];

    for (const key of keys) {
      const value = record[key];
      if (Array.isArray(value)) {
        return value.filter(
          (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object',
        );
      }
    }

    return [];
  }

  private parseTimeBoundary(input?: string): number | null {
    if (!input || input.trim().length === 0) return null;
    const trimmed = input.trim().toLowerCase();

    if (/^\d+$/.test(trimmed)) {
      const asNumber = Number(trimmed);
      return Number.isFinite(asNumber) ? asNumber : null;
    }

    const relative = /^(\d+)([mhd])$/.exec(trimmed);
    if (relative) {
      const value = Number(relative[1]);
      const unit = relative[2];
      const multiplier = unit === 'm' ? 60_000 : unit === 'h' ? 60 * 60_000 : 24 * 60 * 60_000;
      return Date.now() - value * multiplier;
    }

    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }

  private parseTimestamp(value: string | null): number | null {
    if (!value) return null;
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) {
      return asNumber > 10_000_000_000 ? asNumber : asNumber * 1000;
    }

    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }

  private safeIsoTimestamp(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const millis = value > 10_000_000_000 ? value : value * 1000;
      return new Date(millis).toISOString();
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        const millis = numeric > 10_000_000_000 ? numeric : numeric * 1000;
        return new Date(millis).toISOString();
      }
      const parsed = Date.parse(value);
      return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
    }
    return null;
  }

  private matchesStatusCode(statusCode: string | null, filter: string): boolean {
    if (!statusCode) return false;
    const normalizedStatus = statusCode.trim();
    if (normalizedStatus.length === 0) return false;

    const values = filter
      .split(/[,\s/|]+/)
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    if (values.length === 0) return true;

    return values.some((value) => {
      if (/^\d{3}$/.test(value)) {
        return normalizedStatus === value;
      }
      if (/^[1-5]xx$/.test(value)) {
        return normalizedStatus.startsWith(value[0]);
      }
      return normalizedStatus.toLowerCase().includes(value);
    });
  }

  private appendTeamScope(query: URLSearchParams, teamId?: string): void {
    if (!teamId || teamId === 'personal') return;

    // Vercel accepts either teamId or slug depending on value.
    if (teamId.startsWith('team_')) {
      query.set('teamId', teamId);
      return;
    }
    query.set('slug', teamId);
  }

  private async resolveTeamId(
    organizationId: string,
    explicitTeamId?: string,
  ): Promise<string | undefined> {
    if (explicitTeamId && explicitTeamId.trim().length > 0) {
      return explicitTeamId;
    }

    const cached = this.defaultTeamByOrg.get(organizationId);
    if (cached) return cached;

    const status = await this.getConnectionStatus({ organizationId });
    if (status.defaultTeamId) {
      this.defaultTeamByOrg.set(organizationId, status.defaultTeamId);
      return status.defaultTeamId;
    }

    return undefined;
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  }

  private safeString(value: unknown): string | null {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
  }

  private safeNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value.trim());
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private normalizeBaseUrl(input: string): string {
    const value = input.trim();
    return value.endsWith('/') ? value.slice(0, -1) : value;
  }
}
