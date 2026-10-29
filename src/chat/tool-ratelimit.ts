import type { RedisService } from '../redis';

export interface ToolRateLimitConfig {
  windowMs: number;
  maxCalls: number;
}

export interface ToolRateLimitResult {
  allowed: boolean;
  retryAfterMs?: number;
}

export const TOOL_RATE_LIMITS: Record<string, ToolRateLimitConfig> = {
  getVercelRuntimeLogs: { windowMs: 60_000, maxCalls: 10 },
  getVercelDeploymentBuildLogs: { windowMs: 60_000, maxCalls: 10 },
  getVercelBillingCharges: { windowMs: 300_000, maxCalls: 10 },
  summarizeVercelBilling: { windowMs: 300_000, maxCalls: 5 },
  findVercelBillingOptimizationGaps: { windowMs: 300_000, maxCalls: 5 },
  createTask: { windowMs: 60_000, maxCalls: 15 },
  bulkCreateTasks: { windowMs: 60_000, maxCalls: 8 },
  updateTask: { windowMs: 60_000, maxCalls: 20 },
  assignTask: { windowMs: 60_000, maxCalls: 20 },
  sendSlackMessage: { windowMs: 60_000, maxCalls: 10 },
  // Confirmed writes on a remote MCP connector (Linear), shared across its tools.
  connectorToolCall: { windowMs: 60_000, maxCalls: 15 },
  createNotionPage: { windowMs: 60_000, maxCalls: 10 },
  updateNotionPage: { windowMs: 60_000, maxCalls: 15 },
  webSearch: { windowMs: 60_000, maxCalls: 10 },
  fetchWebPage: { windowMs: 60_000, maxCalls: 10 },
  // Each call is a long generation on a larger model.
  createArtifact: { windowMs: 300_000, maxCalls: 10 },
  // Unconfirmed writes to what Flow remembers about the user.
  memory_write: { windowMs: 60_000, maxCalls: 5 },
  memory_delete: { windowMs: 60_000, maxCalls: 3 },
};

const buildRateLimitKey = (toolName: string, userId: string, now: number): string => {
  const config = TOOL_RATE_LIMITS[toolName];
  const bucketStart = Math.floor(now / config.windowMs) * config.windowMs;
  return `ratelimit:tool:${toolName}:${userId}:${bucketStart}`;
};

export async function checkToolRateLimit(
  toolName: string,
  userId: string,
  redis: Pick<RedisService, 'isAvailable' | 'incr' | 'expire' | 'ttl'>,
  now = Date.now(),
): Promise<ToolRateLimitResult> {
  const config = TOOL_RATE_LIMITS[toolName];
  if (!config) {
    return { allowed: true };
  }

  if (!redis.isAvailable()) {
    return { allowed: true };
  }

  const key = buildRateLimitKey(toolName, userId, now);
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, Math.ceil(config.windowMs / 1000));
  }

  if (count <= config.maxCalls) {
    return { allowed: true };
  }

  const ttlSeconds = await redis.ttl(key);
  return {
    allowed: false,
    retryAfterMs: ttlSeconds > 0 ? ttlSeconds * 1000 : config.windowMs,
  };
}
