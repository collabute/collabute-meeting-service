import type { UserContext } from './chat.types';
import { checkVercelConnection, createNotConnectedResponse } from './chat-connections';
import { safeString, asRecord } from './chat-record-utils';
import type { ChatService } from './chat.service';

/**
 * Executors behind the Vercel chat tools (teams, projects, deployments, logs,
 * billing, access links) and the helpers that shape their results. Split out
 * of ChatService.
 */

export interface VercelBillingChargeNormalized {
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

// ============================================================================
// Vercel Tool Execution Methods
// ============================================================================
export async function executeListVercelTeamsTool(svc: ChatService, userContext: UserContext) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_project_selection', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.listTeams({
      organizationId: userContext.organizationId,
    });

    const teams = extractVercelList(raw, ['teams', 'items', 'data']).map((team) => ({
      id: safeString(team.id) ?? safeString(team.teamId) ?? safeString(team.slug),
      name: safeString(team.name) ?? safeString(team.slug) ?? 'Unnamed team',
      slug: safeString(team.slug) ?? null,
    }));

    return {
      type: 'vercel_project_selection',
      selectionKind: 'team',
      teams,
      teamCount: teams.length,
    };
  } catch (error) {
    svc.logger.error(`Vercel list teams tool error: ${error}`);
    return {
      type: 'vercel_project_selection',
      selectionKind: 'team',
      teams: [],
      error: 'Failed to list Vercel teams',
    };
  }
}

export async function executeListVercelProjectsTool(
  svc: ChatService,
  userContext: UserContext,
  teamId?: string,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_project_selection', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.listProjects(
      { organizationId: userContext.organizationId },
      { teamId: teamId ?? connectionStatus.defaultTeamId },
    );

    const projects = extractVercelList(raw, ['projects', 'items', 'data']).map((project) => ({
      id: safeString(project.id) ?? safeString(project.projectId) ?? safeString(project.name),
      name: safeString(project.name) ?? safeString(project.slug) ?? 'Untitled project',
      slug: safeString(project.slug) ?? null,
      framework: safeString(project.framework) ?? null,
      latestDeploymentUrl:
        safeString(project.latestDeploymentUrl) ??
        safeString(project.url) ??
        safeString(project.link) ??
        null,
    }));

    return {
      type: 'vercel_project_selection',
      selectionKind: 'project',
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      projects,
      projectCount: projects.length,
    };
  } catch (error) {
    svc.logger.error(`Vercel list projects tool error: ${error}`);
    return {
      type: 'vercel_project_selection',
      selectionKind: 'project',
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      projects: [],
      error: 'Failed to list Vercel projects',
    };
  }
}

export async function executeGetVercelProjectTool(
  svc: ChatService,
  userContext: UserContext,
  projectId: string,
  teamId?: string,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_project_selection', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.getProject(
      { organizationId: userContext.organizationId },
      { projectId, teamId: teamId ?? connectionStatus.defaultTeamId },
    );

    const record = asRecord(raw) ?? {};
    const project = asRecord(record.project) ?? record;

    return {
      type: 'vercel_project_selection',
      selectionKind: 'project_detail',
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      project: {
        id: safeString(project.id) ?? safeString(project.projectId) ?? projectId,
        name: safeString(project.name) ?? safeString(project.slug) ?? projectId,
        slug: safeString(project.slug) ?? null,
        framework: safeString(project.framework) ?? null,
        domains: extractVercelList(project.domains, ['items'])
          .map((domain) => safeString(domain.name) ?? safeString(domain.domain))
          .filter((domain): domain is string => Boolean(domain)),
        latestDeploymentUrl:
          safeString(project.latestDeploymentUrl) ?? safeString(project.url) ?? null,
      },
    };
  } catch (error) {
    svc.logger.error(`Vercel get project tool error: ${error}`);
    return {
      type: 'vercel_project_selection',
      selectionKind: 'project_detail',
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      project: null,
      error: 'Failed to fetch Vercel project details',
    };
  }
}

export async function executeListVercelDeploymentsTool(
  svc: ChatService,
  userContext: UserContext,
  projectId: string,
  teamId: string | undefined,
  since?: number,
  until?: number,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_deployment_status', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.listDeployments(
      { organizationId: userContext.organizationId },
      {
        projectId,
        teamId: teamId ?? connectionStatus.defaultTeamId,
        since,
        until,
      },
    );

    const deployments = extractVercelList(raw, ['deployments', 'items', 'data']).map(
      (deployment) => ({
        id: safeString(deployment.id) ?? safeString(deployment.uid) ?? null,
        url: resolvePossibleUrl(deployment),
        state:
          safeString(deployment.state) ??
          safeString(deployment.readyState) ??
          safeString(deployment.status) ??
          'UNKNOWN',
        target: safeString(deployment.target) ?? safeString(deployment.environment) ?? null,
        createdAt:
          safeString(deployment.createdAt) ??
          safeString(deployment.created) ??
          safeString(deployment.created_at) ??
          null,
      }),
    );

    const latestDeployment = deployments[0] ?? null;

    return {
      type: 'vercel_deployment_status',
      projectId,
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      deployments,
      deploymentCount: deployments.length,
      latestDeployment,
    };
  } catch (error) {
    svc.logger.error(`Vercel list deployments tool error: ${error}`);
    return {
      type: 'vercel_deployment_status',
      projectId,
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      deployments: [],
      error: 'Failed to list Vercel deployments',
    };
  }
}

export async function executeGetVercelDeploymentTool(
  svc: ChatService,
  userContext: UserContext,
  idOrUrl: string,
  teamId: string | undefined,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_deployment_status', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.getDeployment(
      { organizationId: userContext.organizationId },
      { idOrUrl, teamId: teamId ?? connectionStatus.defaultTeamId },
    );

    const record = asRecord(raw) ?? {};
    const deployment = asRecord(record.deployment) ?? record;

    return {
      type: 'vercel_deployment_status',
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      deployment: {
        id: safeString(deployment.id) ?? safeString(deployment.uid) ?? idOrUrl,
        url: resolvePossibleUrl(deployment) ?? idOrUrl,
        state:
          safeString(deployment.state) ??
          safeString(deployment.readyState) ??
          safeString(deployment.status) ??
          'UNKNOWN',
        target: safeString(deployment.target) ?? safeString(deployment.environment) ?? null,
        createdAt:
          safeString(deployment.createdAt) ??
          safeString(deployment.created) ??
          safeString(deployment.created_at) ??
          null,
        readyAt: safeString(deployment.readyAt) ?? safeString(deployment.ready) ?? null,
        projectId: safeString(deployment.projectId) ?? safeString(deployment.project) ?? null,
      },
    };
  } catch (error) {
    svc.logger.error(`Vercel get deployment tool error: ${error}`);
    return {
      type: 'vercel_deployment_status',
      deployment: null,
      error: 'Failed to get deployment details',
    };
  }
}

export async function executeGetVercelDeploymentBuildLogsTool(
  svc: ChatService,
  userContext: UserContext,
  idOrUrl: string,
  teamId: string | undefined,
  limit: number,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_build_log_summary', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.getDeploymentBuildLogs(
      { organizationId: userContext.organizationId },
      { idOrUrl, teamId: teamId ?? connectionStatus.defaultTeamId, limit },
    );

    const logLines = extractBuildLogLines(raw)
      .map((line) => svc.sanitizeUntrustedText(line))
      .filter((line) => line.length > 0)
      .slice(0, limit);

    const summary = summarizeBuildFailures(logLines);

    return {
      type: 'vercel_build_log_summary',
      idOrUrl,
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      totalLines: logLines.length,
      rootCauses: summary.rootCauses,
      likelyFixes: summary.likelyFixes,
      sampleLogs: summary.sampleLogs,
    };
  } catch (error) {
    svc.logger.error(`Vercel build logs tool error: ${error}`);
    return {
      type: 'vercel_build_log_summary',
      idOrUrl,
      teamId: teamId ?? connectionStatus.defaultTeamId ?? null,
      totalLines: 0,
      rootCauses: [],
      likelyFixes: [],
      sampleLogs: [],
      error: 'Failed to fetch build logs',
    };
  }
}

export async function executeGetVercelRuntimeLogsTool(
  svc: ChatService,
  userContext: UserContext,
  input: {
    projectId: string;
    teamId?: string;
    deploymentId?: string;
    environment?: 'production' | 'preview';
    level?: Array<'error' | 'warning' | 'info' | 'fatal'>;
    statusCode?: string;
    source?: Array<'serverless' | 'edge-function' | 'edge-middleware' | 'static'>;
    since?: string;
    until?: string;
    limit: number;
    query?: string;
    requestId?: string;
  },
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_runtime_incident_summary', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.getRuntimeLogs(
      { organizationId: userContext.organizationId },
      {
        projectId: input.projectId,
        teamId: input.teamId ?? connectionStatus.defaultTeamId,
        deploymentId: input.deploymentId,
        environment: input.environment,
        level: input.level,
        statusCode: input.statusCode,
        source: input.source,
        since: input.since,
        until: input.until,
        limit: input.limit,
        query: input.query,
        requestId: input.requestId,
      },
    );

    const entries = extractRuntimeLogEntries(svc, raw);
    const incidents = clusterRuntimeIncidents(entries);

    return {
      type: 'vercel_runtime_incident_summary',
      projectId: input.projectId,
      teamId: input.teamId ?? connectionStatus.defaultTeamId ?? null,
      totalEntries: entries.length,
      incidentCount: incidents.length,
      incidents,
      filters: {
        deploymentId: input.deploymentId ?? null,
        environment: input.environment ?? null,
        level: input.level ?? null,
        statusCode: input.statusCode ?? null,
        since: input.since ?? '24h',
        until: input.until ?? 'now',
        query: input.query ?? null,
        requestId: input.requestId ?? null,
      },
    };
  } catch (error) {
    svc.logger.error(`Vercel runtime logs tool error: ${error}`);
    return {
      type: 'vercel_runtime_incident_summary',
      projectId: input.projectId,
      teamId: input.teamId ?? connectionStatus.defaultTeamId ?? null,
      totalEntries: 0,
      incidentCount: 0,
      incidents: [],
      filters: {
        deploymentId: input.deploymentId ?? null,
        environment: input.environment ?? null,
        level: input.level ?? null,
        statusCode: input.statusCode ?? null,
        since: input.since ?? '24h',
        until: input.until ?? 'now',
        query: input.query ?? null,
        requestId: input.requestId ?? null,
      },
      error: 'Failed to fetch runtime logs',
    };
  }
}

export async function executeGetVercelBillingChargesTool(
  svc: ChatService,
  userContext: UserContext,
  input: {
    teamId?: string;
    from: string;
    to: string;
    limit: number;
    notes?: string[];
  },
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_billing_summary', 'VERCEL');
  }

  try {
    const billing = await svc.vercelMcp.getBillingCharges(
      { organizationId: userContext.organizationId },
      {
        teamId: input.teamId,
        from: input.from,
        to: input.to,
        limit: input.limit,
      },
    );

    const rows = sanitizeBillingRows(svc, billing.rows);
    if (rows.length === 0) {
      return {
        type: 'vercel_billing_summary',
        from: input.from,
        to: input.to,
        teamId: input.teamId ?? null,
        totalCost: { amount: 0, currency: 'USD' },
        topServices: [],
        topProjects: [],
        dailyTrend: [],
        optimizationGaps: [],
        notes: [...(input.notes ?? []), 'No charges in selected range.'],
      };
    }

    return buildVercelBillingSummaryArtifact({
      rows,
      from: input.from,
      to: input.to,
      teamId: input.teamId ?? null,
      notes: input.notes ?? [],
    });
  } catch (error) {
    svc.logger.error(`Vercel billing charges tool error: ${error}`);
    return {
      type: 'vercel_billing_summary',
      from: input.from,
      to: input.to,
      teamId: input.teamId ?? null,
      totalCost: { amount: 0, currency: 'USD' },
      topServices: [],
      topProjects: [],
      dailyTrend: [],
      optimizationGaps: [],
      notes: input.notes ?? [],
      error: 'Failed to fetch Vercel billing charges',
    };
  }
}

export async function executeSummarizeVercelBillingTool(
  svc: ChatService,
  userContext: UserContext,
  input: {
    teamId?: string;
    from: string;
    to: string;
    groupBy: 'service' | 'project' | 'day';
    notes?: string[];
  },
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_billing_summary', 'VERCEL');
  }

  try {
    const billing = await svc.vercelMcp.getBillingCharges(
      { organizationId: userContext.organizationId },
      {
        teamId: input.teamId,
        from: input.from,
        to: input.to,
        limit: 5000,
      },
    );
    const rows = sanitizeBillingRows(svc, billing.rows);

    if (rows.length === 0) {
      return {
        type: 'vercel_billing_summary',
        from: input.from,
        to: input.to,
        teamId: input.teamId ?? null,
        totalCost: { amount: 0, currency: 'USD' },
        topServices: [],
        topProjects: [],
        dailyTrend: [],
        optimizationGaps: [],
        notes: [...(input.notes ?? []), 'No charges in selected range.'],
      };
    }

    const extraNotes =
      input.groupBy === 'project'
        ? ['Prioritized project-level spend in this summary.']
        : input.groupBy === 'day'
          ? ['Prioritized day-level spend trend in this summary.']
          : ['Prioritized service-level spend in this summary.'];

    return buildVercelBillingSummaryArtifact({
      rows,
      from: input.from,
      to: input.to,
      teamId: input.teamId ?? null,
      notes: [...(input.notes ?? []), ...extraNotes],
    });
  } catch (error) {
    svc.logger.error(`Vercel billing summary tool error: ${error}`);
    return {
      type: 'vercel_billing_summary',
      from: input.from,
      to: input.to,
      teamId: input.teamId ?? null,
      totalCost: { amount: 0, currency: 'USD' },
      topServices: [],
      topProjects: [],
      dailyTrend: [],
      optimizationGaps: [],
      notes: input.notes ?? [],
      error: 'Failed to summarize Vercel billing',
    };
  }
}

export async function executeFindVercelBillingOptimizationGapsTool(
  svc: ChatService,
  userContext: UserContext,
  input: {
    teamId?: string;
    from: string;
    to: string;
    minCostUsd: number;
    notes?: string[];
  },
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_billing_summary', 'VERCEL');
  }

  try {
    const billing = await svc.vercelMcp.getBillingCharges(
      { organizationId: userContext.organizationId },
      {
        teamId: input.teamId,
        from: input.from,
        to: input.to,
        limit: 5000,
      },
    );

    const rows = sanitizeBillingRows(svc, billing.rows);
    if (rows.length === 0) {
      return {
        type: 'vercel_billing_summary',
        from: input.from,
        to: input.to,
        teamId: input.teamId ?? null,
        totalCost: { amount: 0, currency: 'USD' },
        topServices: [],
        topProjects: [],
        dailyTrend: [],
        optimizationGaps: [],
        notes: [...(input.notes ?? []), 'No charges in selected range.'],
      };
    }

    return buildVercelBillingSummaryArtifact({
      rows,
      from: input.from,
      to: input.to,
      teamId: input.teamId ?? null,
      minCostUsd: input.minCostUsd,
      notes: input.notes ?? [],
    });
  } catch (error) {
    svc.logger.error(`Vercel billing optimization tool error: ${error}`);
    return {
      type: 'vercel_billing_summary',
      from: input.from,
      to: input.to,
      teamId: input.teamId ?? null,
      totalCost: { amount: 0, currency: 'USD' },
      topServices: [],
      topProjects: [],
      dailyTrend: [],
      optimizationGaps: [],
      notes: input.notes ?? [],
      error: 'Failed to analyze Vercel billing optimization gaps',
    };
  }
}

export async function executeGetVercelAccessLinkTool(
  svc: ChatService,
  userContext: UserContext,
  url: string,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_access_link', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.getAccessToVercelUrl(
      { organizationId: userContext.organizationId },
      { url },
    );

    const record = asRecord(raw) ?? {};
    const accessUrl =
      safeString(record.url) ??
      safeString(record.accessUrl) ??
      safeString(record.shareableLink) ??
      null;

    return {
      type: 'vercel_access_link',
      url,
      accessUrl,
    };
  } catch (error) {
    svc.logger.error(`Vercel access-link tool error: ${error}`);
    return {
      type: 'vercel_access_link',
      url,
      accessUrl: null,
      error: 'Failed to create access link',
    };
  }
}

export async function executeFetchVercelUrlTool(
  svc: ChatService,
  userContext: UserContext,
  url: string,
) {
  const connectionStatus = await checkVercelConnection(svc, userContext.organizationId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('vercel_web_fetch', 'VERCEL');
  }

  try {
    const raw = await svc.vercelMcp.webFetchVercelUrl(
      { organizationId: userContext.organizationId },
      { url },
    );

    const record = asRecord(raw) ?? {};
    const contentRaw =
      safeString(record.content) ?? safeString(record.body) ?? safeString(record.text) ?? '';

    const preview = svc.sanitizeUntrustedText(contentRaw).slice(0, 1200);

    return {
      type: 'vercel_web_fetch',
      url,
      statusCode: safeString(record.statusCode) ?? safeString(record.status) ?? null,
      preview,
    };
  } catch (error) {
    svc.logger.error(`Vercel web fetch tool error: ${error}`);
    return {
      type: 'vercel_web_fetch',
      url,
      statusCode: null,
      preview: '',
      error: 'Failed to fetch Vercel URL content',
    };
  }
}

export function isVercelBillingChatEnabled(): boolean {
  const raw = (process.env.VERCEL_BILLING_CHAT_ENABLED ?? '').trim().toLowerCase();
  if (!raw) {
    // Default on so billing tools are available unless explicitly disabled.
    return true;
  }
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false;
  }
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export function normalizeBillingWindow(
  fromRaw: string,
  toRaw: string,
): { from: string; to: string; notes: string[] } {
  const notes: string[] = [];
  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  let from = new Date(fromRaw);
  let to = new Date(toRaw);
  if (Number.isNaN(from.getTime())) {
    from = defaultFrom;
    notes.push('Invalid "from" value; defaulted to last 30 days.');
  }
  if (Number.isNaN(to.getTime())) {
    to = now;
    notes.push('Invalid "to" value; defaulted to now.');
  }

  if (to.getTime() < from.getTime()) {
    const temp = from;
    from = to;
    to = temp;
    notes.push('Swapped "from" and "to" because the range was inverted.');
  }

  const maxWindowMs = 365 * 24 * 60 * 60 * 1000;
  if (to.getTime() - from.getTime() > maxWindowMs) {
    from = new Date(to.getTime() - maxWindowMs);
    notes.push('Billing range trimmed to 1 year to match Vercel API limits.');
  }

  return { from: from.toISOString(), to: to.toISOString(), notes };
}

export function sanitizeBillingRows(
  svc: ChatService,
  input: unknown,
): VercelBillingChargeNormalized[] {
  if (!Array.isArray(input)) return [];
  const rows: VercelBillingChargeNormalized[] = [];
  for (const row of input) {
    const record = asRecord(row);
    if (!record) continue;

    const date = safeString(record.date);
    const service = svc.sanitizeUntrustedText(safeString(record.service) ?? 'Unknown service');
    const amount = Number(record.amount);
    const currency = (safeString(record.currency) ?? 'USD').toUpperCase();

    if (!date || !Number.isFinite(amount)) continue;

    rows.push({
      date,
      service: service || 'Unknown service',
      projectId: safeString(record.projectId) ?? undefined,
      projectName: svc.sanitizeUntrustedText(safeString(record.projectName) ?? '') || undefined,
      teamId: safeString(record.teamId) ?? undefined,
      amount,
      currency,
      quantity: Number.isFinite(Number(record.quantity)) ? Number(record.quantity) : undefined,
      unit: safeString(record.unit) ?? undefined,
      raw: asRecord(record.raw) ?? record,
    });
  }

  return rows;
}

export function buildVercelBillingSummaryArtifact(input: {
  rows: VercelBillingChargeNormalized[];
  from: string;
  to: string;
  teamId: string | null;
  minCostUsd?: number;
  notes: string[];
}) {
  const totalsByCurrency = new Map<string, number>();
  for (const row of input.rows) {
    totalsByCurrency.set(row.currency, (totalsByCurrency.get(row.currency) ?? 0) + row.amount);
  }

  const dominantCurrency =
    [...totalsByCurrency.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'USD';
  const totalAmount = totalsByCurrency.get(dominantCurrency) ?? 0;

  const topServices = aggregateBillingByService(input.rows, dominantCurrency);
  const topProjects = aggregateBillingByProject(input.rows, dominantCurrency);
  const dailyTrend = buildDailySpendTrend(input.rows, dominantCurrency);
  const optimizationGaps = detectOptimizationGaps(
    input.rows,
    dominantCurrency,
    input.minCostUsd ?? 10,
  );

  return {
    type: 'vercel_billing_summary',
    from: input.from,
    to: input.to,
    teamId: input.teamId,
    totalCost: {
      amount: Number(totalAmount.toFixed(2)),
      currency: dominantCurrency,
    },
    topServices,
    topProjects,
    dailyTrend,
    optimizationGaps,
    notes: input.notes,
  };
}

export function aggregateBillingByService(
  rows: VercelBillingChargeNormalized[],
  currency: string,
): Array<{ name: string; amount: number; pct: number }> {
  const map = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    if (row.currency !== currency) continue;
    total += row.amount;
    map.set(row.service, (map.get(row.service) ?? 0) + row.amount);
  }

  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, amount]) => ({
      name,
      amount: Number(amount.toFixed(2)),
      pct: total > 0 ? Number(((amount / total) * 100).toFixed(1)) : 0,
    }));
}

export function aggregateBillingByProject(
  rows: VercelBillingChargeNormalized[],
  currency: string,
): Array<{ project: string; amount: number; pct: number }> {
  const map = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    if (row.currency !== currency) continue;
    total += row.amount;
    const project = row.projectName ?? row.projectId ?? 'Unattributed';
    map.set(project, (map.get(project) ?? 0) + row.amount);
  }

  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([project, amount]) => ({
      project,
      amount: Number(amount.toFixed(2)),
      pct: total > 0 ? Number(((amount / total) * 100).toFixed(1)) : 0,
    }));
}

export function buildDailySpendTrend(
  rows: VercelBillingChargeNormalized[],
  currency: string,
): Array<{ date: string; amount: number }> {
  const map = new Map<string, number>();
  for (const row of rows) {
    if (row.currency !== currency) continue;
    map.set(row.date, (map.get(row.date) ?? 0) + row.amount);
  }

  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-30)
    .map(([date, amount]) => ({ date, amount: Number(amount.toFixed(2)) }));
}

export function detectOptimizationGaps(
  rows: VercelBillingChargeNormalized[],
  currency: string,
  minCost: number,
): Array<{ title: string; impactUsd: number; suggestion: string }> {
  const gaps: Array<{
    title: string;
    impactUsd: number;
    suggestion: string;
  }> = [];
  const scopedRows = rows.filter((row) => row.currency === currency);
  if (scopedRows.length === 0) return gaps;

  const serviceTotals = new Map<string, number>();
  const projectTotals = new Map<string, number>();
  const daily = buildDailySpendTrend(scopedRows, currency);

  let total = 0;
  let previewTotal = 0;
  for (const row of scopedRows) {
    total += row.amount;
    const serviceKey = row.service.toLowerCase();
    serviceTotals.set(serviceKey, (serviceTotals.get(serviceKey) ?? 0) + row.amount);

    const project = row.projectName ?? row.projectId ?? 'Unattributed';
    projectTotals.set(project, (projectTotals.get(project) ?? 0) + row.amount);

    if (/preview|edge|function/i.test(serviceKey)) {
      previewTotal += row.amount;
    }
  }

  if (previewTotal >= minCost && total > 0 && previewTotal / total >= 0.45) {
    gaps.push({
      title: 'Preview workload spend is high',
      impactUsd: Number((previewTotal * 0.25).toFixed(2)),
      suggestion:
        'Audit preview retention and concurrency. Reduce unnecessary preview rebuilds and stale preview traffic.',
    });
  }

  const [topService, topServiceAmount] =
    [...serviceTotals.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (topService && topServiceAmount >= minCost && total > 0 && topServiceAmount / total >= 0.6) {
    gaps.push({
      title: `Single service dominates spend (${topService})`,
      impactUsd: Number((topServiceAmount * 0.2).toFixed(2)),
      suggestion:
        'Profile this service for over-provisioning and cache misses; right-size execution and reduce repeated work.',
    });
  }

  if (daily.length >= 2) {
    const latest = daily[daily.length - 1]?.amount ?? 0;
    const prev = daily[daily.length - 2]?.amount ?? 0;
    if (prev > 0) {
      const pct = (latest - prev) / prev;
      if (pct >= 0.35 && latest >= minCost) {
        gaps.push({
          title: 'Day-over-day spend spike detected',
          impactUsd: Number((latest - prev).toFixed(2)),
          suggestion:
            'Review deployment/runtime changes from the spike window and correlate with traffic or release changes.',
        });
      }
    }
  }

  const longTailProjects = [...projectTotals.entries()]
    .filter(([, amount]) => amount >= minCost && amount <= minCost * 5)
    .sort((a, b) => b[1] - a[1]);
  if (longTailProjects.length >= 4) {
    const aggregate = longTailProjects.reduce((sum, [, amount]) => sum + amount, 0);
    gaps.push({
      title: 'Long-tail project spend accumulation',
      impactUsd: Number((aggregate * 0.15).toFixed(2)),
      suggestion:
        'Consolidate low-value projects and remove inactive environments to reduce recurring baseline costs.',
    });
  }

  return gaps.slice(0, 5);
}

export function extractVercelList(input: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(input)) {
    return input.filter(
      (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object',
    );
  }

  const record = asRecord(input);
  if (!record) return [];

  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value.filter(
        (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object',
      );
    }
  }

  if (Array.isArray(record.data)) {
    return record.data.filter(
      (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object',
    );
  }

  if (Array.isArray(record.items)) {
    return record.items.filter(
      (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object',
    );
  }

  return [];
}

export function extractBuildLogLines(input: unknown): string[] {
  if (typeof input === 'string') {
    return input
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  const records = extractVercelList(input, ['logs', 'entries', 'items', 'content']);
  const lines: string[] = [];

  for (const record of records) {
    const line =
      safeString(record.text) ??
      safeString(record.message) ??
      safeString(record.line) ??
      safeString(record.content);
    if (line) lines.push(line);
  }

  if (lines.length > 0) return lines;

  const record = asRecord(input);
  const fallback =
    (record &&
      (safeString(record.text) || safeString(record.message) || safeString(record.content))) ||
    '';

  if (!fallback) return [];
  return fallback
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function summarizeBuildFailures(lines: string[]): {
  rootCauses: Array<{ label: string; count: number }>;
  likelyFixes: string[];
  sampleLogs: string[];
} {
  const patterns: Array<{
    key: string;
    label: string;
    fix: string;
    regex: RegExp;
  }> = [
    {
      key: 'dependency',
      label: 'Missing dependency or import path issue',
      fix: 'Verify package dependencies and module import paths.',
      regex: /(module not found|cannot find module|failed to resolve)/i,
    },
    {
      key: 'typescript',
      label: 'TypeScript or type-check failure',
      fix: 'Fix the reported type errors or align generated types.',
      regex: /(typescript error|type error|ts\d{3,4}|is not assignable)/i,
    },
    {
      key: 'lint',
      label: 'Lint or static analysis failure',
      fix: 'Resolve lint violations or adjust CI lint gates.',
      regex: /(eslint|lint failed|prettier check failed)/i,
    },
    {
      key: 'env',
      label: 'Missing environment variable or secret',
      fix: 'Check required env vars for the target environment in Vercel.',
      regex: /(missing env|environment variable|secret .* not found|process\.env)/i,
    },
    {
      key: 'build_cmd',
      label: 'Build command/package script failed',
      fix: 'Run the build command locally and fix failing script steps.',
      regex: /(command failed|exit code [1-9]|npm err|pnpm err|yarn err)/i,
    },
  ];

  const counts = new Map<string, number>();
  const fixes = new Map<string, string>();

  for (const line of lines) {
    for (const pattern of patterns) {
      if (pattern.regex.test(line)) {
        counts.set(pattern.label, (counts.get(pattern.label) ?? 0) + 1);
        fixes.set(pattern.label, pattern.fix);
      }
    }
  }

  const rootCauses = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([label, count]) => ({ label, count }));

  const likelyFixes = rootCauses
    .map((cause) => fixes.get(cause.label))
    .filter((value): value is string => Boolean(value));

  const sampleLogs = lines
    .filter((line) => /(error|failed|exception|fatal|cannot)/i.test(line))
    .slice(0, 6);

  return {
    rootCauses,
    likelyFixes,
    sampleLogs,
  };
}

export function extractRuntimeLogEntries(
  svc: ChatService,
  input: unknown,
): Array<{
  level: string;
  statusCode: string | null;
  source: string | null;
  requestId: string | null;
  message: string;
  timestamp: string | null;
}> {
  const records = extractVercelList(input, ['logs', 'entries', 'items', 'data']);

  return records
    .map((record) => {
      const message = svc.sanitizeUntrustedText(
        safeString(record.message) ?? safeString(record.text) ?? safeString(record.content) ?? '',
      );

      if (!message) return null;

      return {
        level: safeString(record.level)?.toLowerCase() ?? 'info',
        statusCode: safeString(record.statusCode) ?? safeString(record.status_code) ?? null,
        source: safeString(record.source) ?? null,
        requestId: safeString(record.requestId) ?? safeString(record.request_id) ?? null,
        message,
        timestamp:
          safeString(record.timestamp) ??
          safeString(record.createdAt) ??
          safeString(record.created_at) ??
          null,
      };
    })
    .filter(
      (
        entry,
      ): entry is {
        level: string;
        statusCode: string | null;
        source: string | null;
        requestId: string | null;
        message: string;
        timestamp: string | null;
      } => entry !== null,
    );
}

export function clusterRuntimeIncidents(
  entries: Array<{
    level: string;
    statusCode: string | null;
    source: string | null;
    requestId: string | null;
    message: string;
    timestamp: string | null;
  }>,
): Array<{
  signature: string;
  level: string;
  statusCode: string | null;
  source: string | null;
  count: number;
  latestTimestamp: string | null;
  sampleMessage: string;
  requestIds: string[];
}> {
  const buckets = new Map<
    string,
    {
      signature: string;
      level: string;
      statusCode: string | null;
      source: string | null;
      count: number;
      latestTimestamp: string | null;
      sampleMessage: string;
      requestIds: Set<string>;
    }
  >();

  for (const entry of entries) {
    const signature = entry.message
      .toLowerCase()
      .replace(/\b[0-9a-f]{8,}\b/g, '#id')
      .replace(/\b\d+\b/g, '#')
      .slice(0, 120);
    const key = `${entry.level}|${entry.statusCode ?? 'none'}|${signature}`;

    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        signature,
        level: entry.level,
        statusCode: entry.statusCode,
        source: entry.source,
        count: 1,
        latestTimestamp: entry.timestamp,
        sampleMessage: entry.message,
        requestIds: entry.requestId ? new Set([entry.requestId]) : new Set(),
      });
      continue;
    }

    existing.count += 1;
    if (
      entry.timestamp &&
      (!existing.latestTimestamp || entry.timestamp > existing.latestTimestamp)
    ) {
      existing.latestTimestamp = entry.timestamp;
    }
    if (entry.requestId) {
      existing.requestIds.add(entry.requestId);
    }
  }

  return [...buckets.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
    .map((bucket) => ({
      signature: bucket.signature,
      level: bucket.level,
      statusCode: bucket.statusCode,
      source: bucket.source,
      count: bucket.count,
      latestTimestamp: bucket.latestTimestamp,
      sampleMessage: bucket.sampleMessage,
      requestIds: [...bucket.requestIds].slice(0, 3),
    }));
}

export function resolvePossibleUrl(record: Record<string, unknown>): string | null {
  const direct =
    safeString(record.url) ??
    safeString(record.inspectUrl) ??
    safeString(record.host) ??
    safeString(record.alias);

  if (!direct) return null;
  if (direct.startsWith('http://') || direct.startsWith('https://')) {
    return direct;
  }
  return `https://${direct}`;
}
