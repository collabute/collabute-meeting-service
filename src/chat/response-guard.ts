import type { ToolCallData } from './tool-call.types';

const GENERIC_RESPONSE_PATTERNS = [
  /need more context/i,
  /be more specific/i,
  /could you clarify/i,
  /i didn'?t understand/i,
  /not sure what you mean/i,
  /can you elaborate/i,
  /let me start by/i,
  /now let me/i,
  /^i(?:'|’)ll help you/i,
];

const SERVICE_ERROR_RESPONSE =
  "I'm having trouble connecting to some services right now. Please try again in a moment.";

const DEFAULT_GENERIC_RESPONSE =
  "I retrieved data for this request but couldn't turn it into a reliable answer. Please retry; you don't need to rephrase the request.";

const extractFirstMeaningfulLine = (text: string): string => {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (!line.startsWith('#')) {
      return line;
    }
  }

  return lines[0] ?? '';
};

const extractMeetingSummaries = (
  toolCalls: ToolCallData[],
): Array<{ title: string; summary: string }> => {
  const summaries: Array<{ title: string; summary: string }> = [];

  for (const toolCall of toolCalls) {
    const result = toolCall.result;
    if (!result || typeof result !== 'object') continue;
    if (result.type !== 'meeting_summary') continue;

    const meeting = result.meeting as { title?: unknown; brief?: unknown };
    const title = typeof meeting?.title === 'string' ? meeting.title.trim() : '';
    const brief =
      typeof meeting?.brief === 'string' ? extractFirstMeaningfulLine(meeting.brief) : '';

    if (title && brief) {
      summaries.push({ title, summary: brief });
    }
  }

  return summaries;
};

const extractRecentMeetingTitles = (toolCalls: ToolCallData[]): string[] => {
  const titles: string[] = [];

  for (const toolCall of toolCalls) {
    const result = toolCall.result;
    if (!result || typeof result !== 'object') continue;
    if (result.type !== 'meetings') continue;

    const meetings = result.meetings as Array<{ title?: unknown }> | undefined;
    if (!Array.isArray(meetings)) continue;

    for (const meeting of meetings) {
      const title = typeof meeting?.title === 'string' ? meeting.title.trim() : '';
      if (title) {
        titles.push(title);
      }
    }
  }

  return titles;
};

const extractLatestVercelBillingResult = (
  toolCalls: ToolCallData[],
): Record<string, unknown> | null => {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const result = toolCalls[i]?.result;
    if (!result || typeof result !== 'object') continue;
    if ((result as Record<string, unknown>).type !== 'vercel_billing_summary') {
      continue;
    }
    return result as Record<string, unknown>;
  }
  return null;
};

const extractLatestWebSearchSummary = (toolCalls: ToolCallData[]): string | null => {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const result = toolCalls[i]?.result;
    if (!result || typeof result !== 'object') continue;
    if ((result as Record<string, unknown>).type !== 'web_search_results') continue;

    const record = result as Record<string, unknown>;
    const answer = typeof record.answer === 'string' ? record.answer.trim() : '';
    if (answer) return answer;

    const results = Array.isArray(record.results)
      ? (record.results as Array<{ title?: unknown; url?: unknown }>)
      : [];
    const top = results.find((r) => typeof r.title === 'string' && r.title.trim());
    if (top) {
      return `Here's what I found on the web: ${(top.title as string).trim()} (${String(top.url ?? '')}).`;
    }

    return "I searched the web but didn't find a clear answer.";
  }
  return null;
};

const extractLatestWebPageSummary = (toolCalls: ToolCallData[]): string | null => {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const result = toolCalls[i]?.result;
    if (!result || typeof result !== 'object') continue;
    if ((result as Record<string, unknown>).type !== 'web_page') continue;

    const url = (result as Record<string, unknown>).url;
    return typeof url === 'string' && url
      ? `I read the page at ${url}.`
      : 'I read the requested web page.';
  }
  return null;
};

const extractLatestNotConnectedMessage = (toolCalls: ToolCallData[]): string | null => {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const result = toolCalls[i]?.result;
    if (!result || typeof result !== 'object') continue;

    const record = result as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : '';
    const reason = typeof record.reason === 'string' ? record.reason : '';
    const isConnectPrompt =
      type === 'connect_prompt' ||
      type === 'access_prompt' ||
      record.notConnected === true ||
      reason === 'reconnect_required' ||
      reason === 'permission_denied';
    if (!isConnectPrompt) continue;

    const message = typeof record.message === 'string' ? record.message.trim() : '';
    if (message) {
      return message;
    }

    const integrationName =
      typeof record.integrationName === 'string' ? record.integrationName.trim() : '';
    if (integrationName) {
      return `I can help with that, but ${integrationName} isn't connected yet. Connect it and I'll continue.`;
    }
  }

  return null;
};

const extractTaskSummary = (toolCalls: ToolCallData[]): string | null => {
  const tasks = new Map<string, Record<string, unknown>>();
  let ownerlessTotal: number | null = null;
  let staleTotal: number | null = null;

  for (const toolCall of toolCalls) {
    const result = toolCall.result;
    if (!result || typeof result !== 'object') continue;
    const record = result as Record<string, unknown>;
    if (typeof record.ownerlessTotal === 'number') ownerlessTotal = record.ownerlessTotal;
    if (typeof record.staleTotal === 'number') staleTotal = record.staleTotal;
    if (!Array.isArray(record.tasks)) continue;

    for (const task of record.tasks) {
      if (!task || typeof task !== 'object') continue;
      const taskRecord = task as Record<string, unknown>;
      const identity = [taskRecord.externalKey, taskRecord.id, taskRecord.title].find(
        (value) => typeof value === 'string' && value.trim(),
      );
      if (typeof identity === 'string') tasks.set(identity.toLowerCase(), taskRecord);
    }
  }

  if (tasks.size === 0) return null;
  const lines = [...tasks.values()].slice(0, 8).map((task) => {
    const key = typeof task.externalKey === 'string' ? `${task.externalKey}: ` : '';
    const title = typeof task.title === 'string' ? task.title : 'Untitled task';
    const stale = typeof task.staleDays === 'number' ? `, stalled ${task.staleDays} days` : '';
    return `- ${key}${title}${stale}`;
  });
  const headline =
    ownerlessTotal !== null || staleTotal !== null
      ? `I found ${ownerlessTotal ?? tasks.size} ownerless task${(ownerlessTotal ?? tasks.size) === 1 ? '' : 's'}${staleTotal !== null ? `; ${staleTotal} are stalled` : ''}.`
      : `I found ${tasks.size} relevant task${tasks.size === 1 ? '' : 's'}.`;
  return `${headline}\n${lines.join('\n')}`;
};

const formatCurrency = (amount: number, currency: string): string => {
  const safeCurrency = currency || 'USD';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: safeCurrency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${safeCurrency} ${amount.toFixed(2)}`;
  }
};

const buildVercelBillingSummary = (result: Record<string, unknown>): string | null => {
  if (result.notConnected === true) {
    return 'Vercel is not connected for this organization. Connect Vercel, then retry this request.';
  }

  if (typeof result.error === 'string' && result.error.trim()) {
    return `I could not fetch Vercel billing data: ${result.error}. Please reconnect Vercel with billing read access and try again.`;
  }

  const totalCost = result.totalCost as { amount?: unknown; currency?: unknown } | undefined;
  const amount = Number(totalCost?.amount ?? 0);
  const currency = typeof totalCost?.currency === 'string' ? totalCost.currency : 'USD';

  const topServices = Array.isArray(result.topServices)
    ? (result.topServices as Array<{ name?: unknown; amount?: unknown }>)
    : [];
  const topProjects = Array.isArray(result.topProjects)
    ? (result.topProjects as Array<{ project?: unknown; amount?: unknown }>)
    : [];
  const gaps = Array.isArray(result.optimizationGaps)
    ? (result.optimizationGaps as Array<{
        title?: unknown;
        impactUsd?: unknown;
      }>)
    : [];
  const notes = Array.isArray(result.notes)
    ? result.notes.filter((n): n is string => typeof n === 'string')
    : [];

  if (amount <= 0) {
    if (notes.some((n) => /no charges in selected range/i.test(n))) {
      return 'No Vercel charges were found in the selected date range.';
    }
    return 'I did not find billable Vercel usage in the selected date range.';
  }

  const service = topServices[0];
  const project = topProjects[0];
  const serviceText =
    service && typeof service.name === 'string' && Number.isFinite(Number(service.amount))
      ? `${service.name} (${formatCurrency(Number(service.amount), currency)})`
      : null;
  const projectText =
    project && typeof project.project === 'string' && Number.isFinite(Number(project.amount))
      ? `${project.project} (${formatCurrency(Number(project.amount), currency)})`
      : null;

  let summary = `Total Vercel spend in this range is ${formatCurrency(amount, currency)}.`;
  if (serviceText) summary += ` Top cost driver: ${serviceText}.`;
  if (projectText) summary += ` Highest-cost project: ${projectText}.`;
  if (gaps.length > 0) {
    const topGap = gaps[0];
    const impact =
      Number.isFinite(Number(topGap.impactUsd)) && Number(topGap.impactUsd) > 0
        ? ` (~${formatCurrency(Number(topGap.impactUsd), 'USD')} potential impact)`
        : '';
    const title = typeof topGap.title === 'string' ? topGap.title : 'Optimization gap identified';
    summary += ` ${title}${impact}.`;
  }
  return summary;
};

export const isGenericResponse = (response: string): boolean => {
  const trimmed = response.trim();
  if (!trimmed) return true;
  if (/^(let me|i(?:'|’)ll|i will)\b/i.test(trimmed) && trimmed.length < 220) {
    return true;
  }

  return GENERIC_RESPONSE_PATTERNS.some((pattern) => pattern.test(trimmed));
};

export const buildToolSummary = (toolCalls: ToolCallData[]): string | null => {
  const vercelBillingResult = extractLatestVercelBillingResult(toolCalls);
  if (vercelBillingResult) {
    return buildVercelBillingSummary(vercelBillingResult);
  }

  const taskSummary = extractTaskSummary(toolCalls);
  if (taskSummary) {
    return taskSummary;
  }

  const summaries = extractMeetingSummaries(toolCalls);
  if (summaries.length > 0) {
    const lines = summaries.slice(0, 3).map((summary) => `- ${summary.title}: ${summary.summary}`);
    return `Here's a quick recap of your recent meetings:\n${lines.join('\n')}`;
  }

  const recentTitles = extractRecentMeetingTitles(toolCalls);
  if (recentTitles.length > 0) {
    const lines = recentTitles.slice(0, 5).map((title) => `- ${title}`);
    return `Here are your most recent meetings:\n${lines.join('\n')}`;
  }

  const webSearchSummary = extractLatestWebSearchSummary(toolCalls);
  if (webSearchSummary) {
    return webSearchSummary;
  }

  const webPageSummary = extractLatestWebPageSummary(toolCalls);
  if (webPageSummary) {
    return webPageSummary;
  }

  const notConnectedMessage = extractLatestNotConnectedMessage(toolCalls);
  if (notConnectedMessage) {
    return notConnectedMessage;
  }

  return null;
};

export const buildFallbackResponse = (
  toolCalls: ToolCallData[],
  allToolsFailed: boolean,
): string => {
  const summary = buildToolSummary(toolCalls);
  if (summary) return summary;

  if (allToolsFailed) {
    return SERVICE_ERROR_RESPONSE;
  }

  return DEFAULT_GENERIC_RESPONSE;
};
