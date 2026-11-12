import type { UserContext } from './chat.types';
import type { ChatService } from './chat.service';

/**
 * Executors behind the product-insights chat tools (insights, build
 * recommendations, feedback, pain points, feature requests). Split out of
 * ChatService.
 */

export function isProductInsightsChatEnabled(): boolean {
  const raw = (process.env.PRODUCT_INSIGHTS_CHAT_ENABLED ?? '').trim().toLowerCase();
  if (!raw) {
    return true;
  }
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') {
    return false;
  }
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

// ============================================================================
// Product Manager Tool Execution Methods
// ============================================================================

/**
 * Execute product insights tool
 */
export async function executeProductInsightsTool(
  svc: ChatService,
  userContext: UserContext,
  insightType?: string,
  timeRange?: string,
) {
  const gatewayUrl = process.env.API_GATEWAY_URL;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;

  if (!gatewayUrl) {
    return {
      type: 'product_insights',
      error: 'Gateway not configured',
    };
  }

  try {
    const params = new URLSearchParams();
    if (insightType && insightType !== 'all') {
      params.append('type', insightType);
    }
    if (timeRange) params.append('timeRange', timeRange);

    const response = await fetch(`${gatewayUrl}/api/product-insights/dashboard?${params}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userContext.userId,
        'x-organization-id': userContext.organizationId,
        ...(serviceKey && { 'x-internal-key': serviceKey }),
      },
    });

    if (!response.ok) {
      return {
        type: 'product_insights',
        error: 'Failed to fetch product insights',
      };
    }

    const data = await response.json();
    return {
      type: 'product_insights',
      dashboard: data,
    };
  } catch (error) {
    svc.logger.error(`Product insights tool error: ${error}`);
    return {
      type: 'product_insights',
      error: 'Failed to fetch product insights',
    };
  }
}

/**
 * Execute build recommendations tool
 */
export async function executeBuildRecommendationsTool(
  svc: ChatService,
  userContext: UserContext,
  limit: number,
  priority?: string,
) {
  const gatewayUrl = process.env.API_GATEWAY_URL;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;

  if (!gatewayUrl) {
    return {
      type: 'build_recommendations',
      recommendations: [],
      error: 'Gateway not configured',
    };
  }

  try {
    const params = new URLSearchParams({
      limit: String(limit),
    });
    if (priority && priority !== 'all') {
      params.append('priority', priority);
    }

    const response = await fetch(`${gatewayUrl}/api/build-recommendations?${params}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userContext.userId,
        'x-organization-id': userContext.organizationId,
        ...(serviceKey && { 'x-internal-key': serviceKey }),
      },
    });

    if (!response.ok) {
      return {
        type: 'build_recommendations',
        recommendations: [],
        error: 'Failed to fetch recommendations',
      };
    }

    const data = await response.json();
    return {
      type: 'build_recommendations',
      recommendations: data.recommendations || [],
    };
  } catch (error) {
    svc.logger.error(`Build recommendations tool error: ${error}`);
    return {
      type: 'build_recommendations',
      recommendations: [],
      error: 'Failed to fetch recommendations',
    };
  }
}

/**
 * Execute search feedback tool
 */
export async function executeSearchFeedbackTool(
  svc: ChatService,
  userContext: UserContext,
  query: string,
  sourceType?: string,
  limit: number = 20,
) {
  const gatewayUrl = process.env.API_GATEWAY_URL;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;

  if (!gatewayUrl) {
    return {
      type: 'feedback_search',
      results: [],
      error: 'Gateway not configured',
    };
  }

  try {
    const params = new URLSearchParams({
      query,
      limit: String(limit),
    });
    if (sourceType && sourceType !== 'all') {
      params.append('sourceType', sourceType);
    }

    const response = await fetch(`${gatewayUrl}/api/feedback/search?${params}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userContext.userId,
        'x-organization-id': userContext.organizationId,
        ...(serviceKey && { 'x-internal-key': serviceKey }),
      },
    });

    if (!response.ok) {
      return {
        type: 'feedback_search',
        results: [],
        error: 'Failed to search feedback',
      };
    }

    const data = await response.json();
    return {
      type: 'feedback_search',
      query,
      results: data.feedback || [],
      total: data.total || 0,
    };
  } catch (error) {
    svc.logger.error(`Search feedback tool error: ${error}`);
    return {
      type: 'feedback_search',
      results: [],
      error: 'Failed to search feedback',
    };
  }
}

/**
 * Execute get feedback tool
 */
export async function executeGetFeedbackTool(
  svc: ChatService,
  userContext: UserContext,
  feedbackId: string,
) {
  const gatewayUrl = process.env.API_GATEWAY_URL;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;

  if (!gatewayUrl) {
    return {
      type: 'feedback_detail',
      feedback: null,
      error: 'Gateway not configured',
    };
  }

  try {
    const response = await fetch(`${gatewayUrl}/api/feedback/${feedbackId}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userContext.userId,
        'x-organization-id': userContext.organizationId,
        ...(serviceKey && { 'x-internal-key': serviceKey }),
      },
    });

    if (!response.ok) {
      return {
        type: 'feedback_detail',
        feedback: null,
        error: 'Failed to fetch feedback',
      };
    }

    const feedback = await response.json();
    return {
      type: 'feedback_detail',
      feedback,
    };
  } catch (error) {
    svc.logger.error(`Get feedback tool error: ${error}`);
    return {
      type: 'feedback_detail',
      feedback: null,
      error: 'Failed to fetch feedback',
    };
  }
}

/**
 * Execute pain point details tool
 */
export async function executePainPointTool(
  svc: ChatService,
  userContext: UserContext,
  insightId: string,
) {
  const gatewayUrl = process.env.API_GATEWAY_URL;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;

  if (!gatewayUrl) {
    return {
      type: 'pain_point_detail',
      insight: null,
      error: 'Gateway not configured',
    };
  }

  try {
    const response = await fetch(`${gatewayUrl}/api/product-insights/${insightId}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userContext.userId,
        'x-organization-id': userContext.organizationId,
        ...(serviceKey && { 'x-internal-key': serviceKey }),
      },
    });

    if (!response.ok) {
      return {
        type: 'pain_point_detail',
        insight: null,
        error: 'Failed to fetch pain point',
      };
    }

    const insight = await response.json();
    return {
      type: 'pain_point_detail',
      insight,
    };
  } catch (error) {
    svc.logger.error(`Pain point tool error: ${error}`);
    return {
      type: 'pain_point_detail',
      insight: null,
      error: 'Failed to fetch pain point',
    };
  }
}

/**
 * Execute feature request details tool
 */
export async function executeFeatureRequestTool(
  svc: ChatService,
  userContext: UserContext,
  insightId: string,
) {
  const gatewayUrl = process.env.API_GATEWAY_URL;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;

  if (!gatewayUrl) {
    return {
      type: 'feature_request_detail',
      insight: null,
      error: 'Gateway not configured',
    };
  }

  try {
    const response = await fetch(`${gatewayUrl}/api/product-insights/${insightId}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-user-id': userContext.userId,
        'x-organization-id': userContext.organizationId,
        ...(serviceKey && { 'x-internal-key': serviceKey }),
      },
    });

    if (!response.ok) {
      return {
        type: 'feature_request_detail',
        insight: null,
        error: 'Failed to fetch feature request',
      };
    }

    const insight = await response.json();
    return {
      type: 'feature_request_detail',
      insight,
    };
  } catch (error) {
    svc.logger.error(`Feature request tool error: ${error}`);
    return {
      type: 'feature_request_detail',
      insight: null,
      error: 'Failed to fetch feature request',
    };
  }
}
