export * from './communication-service.client';
export * from './gateway-memory.client';
export * from './inbox.client';
export {
  TaskServiceClient,
  type LinearIssue,
  type CreateSubIssueRequest,
  type UpdateIssueRequest,
  type CreateIssueResponse,
  type UpdateIssueResponse,
  type GetIssueContextResponse,
  // ServiceCallContext is intentionally omitted - use from communication-service.client
} from './task-service.client';
