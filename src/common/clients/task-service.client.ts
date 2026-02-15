import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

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
@Injectable()
export class TaskServiceClient {
  private readonly logger = new Logger(TaskServiceClient.name);
  private readonly baseUrl: string;
  private readonly serviceKey: string | undefined;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl =
      this.configService.get<string>('TASK_SERVICE_URL') ??
      'http://localhost:3004';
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
    return this.call<UpdateIssueResponse>(
      ctx,
      `/internal/linear/issues/${request.issueId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          title: request.title,
          description: request.description,
          stateId: request.stateId,
          priority: request.priority,
          addComment: request.addComment,
        }),
      },
    );
  }

  /**
   * Get issue context including related meetings
   */
  async getIssueContext(
    ctx: ServiceCallContext,
    issueId: string,
  ): Promise<GetIssueContextResponse> {
    return this.call<GetIssueContextResponse>(
      ctx,
      `/internal/linear/issues/${issueId}/context`,
    );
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
          'x-organization-id': ctx.organizationId,
          ...(ctx.userId && { 'x-user-id': ctx.userId }),
          ...(this.serviceKey && { 'x-internal-service-key': this.serviceKey }),
        },
        ...(options?.body && { body: options.body }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorBody = await response.text().catch(() => 'Unknown error');
        this.logger.error(
          `Task service error: ${response.status} - ${errorBody}`,
        );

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
