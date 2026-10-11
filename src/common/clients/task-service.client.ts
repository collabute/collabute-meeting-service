import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { buildSignedInternalHeaders } from '../utils/internal-context';

/**
 * Linear issue from Task Service
 */
export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string;
  state?: string;
  priority?: number;
  url: string;
}

/**
 * Create sub-issue request
 */
export interface CreateSubIssueRequest {
  parentIssueId: string;
  title: string;
  description?: string;
  priority?: number;
}

/**
 * Update issue request
 */
export interface UpdateIssueRequest {
  issueId: string;
  title?: string;
  description?: string;
  stateId?: string;
  priority?: number;
  addComment?: string;
}

/**
 * Response types from Task Service
 */
export interface CreateIssueResponse {
  success: boolean;
  issue?: LinearIssue;
  error?: string;
}

export interface UpdateIssueResponse {
  success: boolean;
  issue?: LinearIssue;
  error?: string;
}

export interface GetIssueContextResponse {
  success: boolean;
  issue?: LinearIssue;
  subIssues?: LinearIssue[];
  parentIssue?: LinearIssue;
  relatedMeetings?: Array<{
    id: string;
    title: string;
    date: string;
    summary?: string;
  }>;
  error?: string;
}

/**
 * Jira issue from Task Service
 */
export interface JiraIssueResult {
  id: string;
  key: string;
  summary: string;
  url?: string;
  priority?: string;
  status?: string;
}

/**
 * Create Jira sub-task request
 */
export interface CreateJiraSubTaskRequest {
  parentIssueId: string;
  summary: string;
  description?: string;
  priorityName?: string;
}

/**
 * Update Jira issue request
 */
export interface UpdateJiraIssueRequest {
  issueId: string;
  summary?: string;
  description?: string;
  priorityName?: string;
  addComment?: string;
}

/**
 * Jira issue response from internal API
 */
export interface JiraIssueResponse {
  success: boolean;
  issue?: JiraIssueResult;
  error?: string;
}

/**
 * Jira issue context response
 */
export interface JiraIssueContextResponse {
  success: boolean;
  issue?: JiraIssueResult & { description?: unknown };
  subIssues?: JiraIssueResult[];
  parentIssue?: JiraIssueResult | null;
  relatedMeetings?: Array<{
    id: string;
    title: string;
    date: string;
    summary?: string;
  }>;
  error?: string;
}

/**
 * Context for internal service calls
 */
export interface ServiceCallContext {
  organizationId: string;
  userId?: string;
}

const TIMEOUT = 10000;

/**
 * Client for Task Management Service Linear API.
 * Used by AI tools to create/update Linear issues.
 */
export interface CreateTaskFromActionInput {
  organizationId: string;
  userId: string;
  actionId: string;
  meetingId: string;
  title: string;
  description?: string;
  providerType?: 'LINEAR' | 'JIRA' | 'ASANA' | 'MONDAY';
  assigneeExternalId?: string;
  /** Spoken name; task-service matches it when no id is given. */
  assigneeName?: string;
  dueDate?: string;
  sourceSegmentId?: string;
  sourceStartTime?: number;
}

export interface CreateTaskFromActionResult {
  /** external_tasks.id */
  internalTaskId?: string;
  externalTaskId?: string;
  externalTaskKey?: string;
  externalTaskUrl?: string;
  error?: string;
}

@Injectable()
export class TaskServiceClient {
  private readonly logger = new Logger(TaskServiceClient.name);
  private readonly baseUrl: string;
  private readonly serviceKey: string | undefined;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl = this.configService.get<string>('TASK_SERVICE_URL') ?? 'http://localhost:3004';
    this.serviceKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
  }

  /**
   * Create a sub-issue under a parent issue
   */
  async createSubIssue(
    ctx: ServiceCallContext,
    request: CreateSubIssueRequest,
  ): Promise<CreateIssueResponse> {
    return this.call<CreateIssueResponse>(ctx, '/internal/linear/sub-issues', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  }

  /**
   * Update an existing issue
   */
  async updateIssue(
    ctx: ServiceCallContext,
    request: UpdateIssueRequest,
  ): Promise<UpdateIssueResponse> {
    return this.call<UpdateIssueResponse>(ctx, `/internal/linear/issues/${request.issueId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        title: request.title,
        description: request.description,
        stateId: request.stateId,
        priority: request.priority,
        addComment: request.addComment,
      }),
    });
  }

  /**
   * Get issue context including related meetings
   */
  async getIssueContext(
    ctx: ServiceCallContext,
    issueId: string,
  ): Promise<GetIssueContextResponse> {
    return this.call<GetIssueContextResponse>(ctx, `/internal/linear/issues/${issueId}/context`);
  }

  /**
   * Find meetings related to an issue (by title, description, or linked content)
   */
  async findRelatedMeetings(
    ctx: ServiceCallContext,
    query: string,
    limit = 5,
  ): Promise<{
    meetings: Array<{
      id: string;
      title: string;
      date: string;
      summary?: string;
      relevanceScore?: number;
    }>;
  }> {
    const params = new URLSearchParams({
      query,
      limit: String(limit),
    });

    return this.call<{
      meetings: Array<{
        id: string;
        title: string;
        date: string;
        summary?: string;
        relevanceScore?: number;
      }>;
    }>(ctx, `/internal/linear/meetings/search?${params}`);
  }

  /**
   * Create a sub-task under a Jira parent issue
   */
  async createJiraSubTask(
    ctx: ServiceCallContext,
    request: CreateJiraSubTaskRequest,
  ): Promise<JiraIssueResponse> {
    return this.call<JiraIssueResponse>(ctx, '/internal/jira/sub-tasks', {
      method: 'POST',
      body: JSON.stringify(request),
    });
  }

  /**
   * Update an existing Jira issue
   */
  async updateJiraIssue(
    ctx: ServiceCallContext,
    request: UpdateJiraIssueRequest,
  ): Promise<JiraIssueResponse> {
    return this.call<JiraIssueResponse>(ctx, `/internal/jira/issues/${request.issueId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        summary: request.summary,
        description: request.description,
        priorityName: request.priorityName,
        addComment: request.addComment,
      }),
    });
  }

  /**
   * Get Jira issue context (sub-tasks, parent, related meetings)
   */
  async getJiraIssueContext(
    ctx: ServiceCallContext,
    issueId: string,
  ): Promise<JiraIssueContextResponse> {
    return this.call<JiraIssueContextResponse>(ctx, `/internal/jira/issues/${issueId}/context`);
  }

  /**
   * Create a ticket from a detected meeting action, in the organization's task
   * provider. Task-service is idempotent per action, so a retry returns the
   * ticket it already made. Never throws.
   */
  async createTaskFromAction(
    input: CreateTaskFromActionInput,
  ): Promise<CreateTaskFromActionResult> {
    const result = await this.call<CreateTaskFromActionResult & { success?: boolean }>(
      { organizationId: input.organizationId, userId: input.userId },
      '/internal/tasks',
      {
        method: 'POST',
        body: JSON.stringify({
          actionId: input.actionId,
          meetingId: input.meetingId,
          title: input.title,
          description: input.description,
          providerType: input.providerType,
          assigneeExternalId: input.assigneeExternalId,
          assigneeName: input.assigneeName,
          dueDate: input.dueDate,
          sourceSegmentId: input.sourceSegmentId,
          sourceStartTime: input.sourceStartTime,
        }),
      },
    );
    // internalTaskId is missing when the ticket was filed but not yet cached;
    // that is still a filed ticket, and retrying would duplicate it.
    if (result.success === false || !(result.internalTaskId || result.externalTaskId)) {
      return { error: result.error ?? 'Task service returned no ticket' };
    }
    return {
      internalTaskId: result.internalTaskId,
      externalTaskId: result.externalTaskId,
      externalTaskKey: result.externalTaskKey,
      externalTaskUrl: result.externalTaskUrl,
    };
  }

  /**
   * Make HTTP call to Task Service
   */
  private async call<T>(
    ctx: ServiceCallContext,
    path: string,
    options?: { method?: string; body?: string },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const method = options?.method ?? 'GET';

    this.logger.debug(`${method} ${path}`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...buildSignedInternalHeaders(
            {
              organizationId: ctx.organizationId,
              userId: ctx.userId ?? 'service',
            },
            this.serviceKey,
          ),
        },
        ...(options?.body && { body: options.body }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        this.logger.error({
          code: 'TASK_SERVICE_UPSTREAM_ERROR',
          status: response.status,
          requestId: response.headers.get('x-request-id') ?? null,
          route: path.split('?')[0],
        });

        return {
          success: false,
          error: `Service error: ${response.status}`,
        } as T;
      }

      return (await response.json()) as T;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        return {
          success: false,
          error: `Request timeout after ${TIMEOUT}ms`,
        } as T;
      }

      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Task service call failed: ${message}`);

      return {
        success: false,
        error: `Connection failed: ${message}`,
      } as T;
    }
  }
}
