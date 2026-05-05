import { Permission } from '../common/guards/permissions.guard';
import {
  authorizeToolAccess,
  filterAuthorizedToolNames,
  type OrganizationToolSettings,
  type ToolAuthorizationUserContext,
} from './tool-authorization';

const baseUser = (overrides: Partial<ToolAuthorizationUserContext> = {}): ToolAuthorizationUserContext => ({
  organizationId: 'org_1',
  role: 'member',
  permissions: [],
  ...overrides,
});

const baseSettings = (overrides: Partial<OrganizationToolSettings> = {}): OrganizationToolSettings => ({
  activeTaskProvider: 'LINEAR',
  hasSlackConnected: true,
  hasVercelConnected: true,
  hasPosthogConnected: true,
  hasInsightsFeature: true,
  hasVercelBillingAccess: true,
  ...overrides,
});

describe('authorizeToolAccess', () => {
  it('denies Slack mutation when integration write permission is missing', () => {
    const result = authorizeToolAccess(
      'prepareSendSlackMessage',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings(),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/send Slack messages/i);
  });

  it('allows Slack mutation when integration configure permission is present', () => {
    const result = authorizeToolAccess(
      'prepareSendSlackMessage',
      baseUser({ permissions: [Permission.INTEGRATION_CONFIGURE] }),
      baseSettings(),
    );

    expect(result.allowed).toBe(true);
  });

  it('denies task reads when no task provider is connected', () => {
    const result = authorizeToolAccess(
      'getMyTasks',
      baseUser({ permissions: [Permission.TASK_VIEW] }),
      baseSettings({ activeTaskProvider: null }),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/No task provider/i);
  });

  it('denies Vercel access when the org is not connected', () => {
    const result = authorizeToolAccess(
      'listVercelDeployments',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasVercelConnected: false }),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/Vercel is not connected/i);
  });

  it('denies PostHog access when the org is not connected', () => {
    const result = authorizeToolAccess(
      'posthogAskAnalytics',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasPosthogConnected: false }),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/PostHog is not connected/i);
  });

  it('denies insights tools when the feature is disabled', () => {
    const result = authorizeToolAccess(
      'getProductInsights',
      baseUser({ permissions: [Permission.MEETING_VIEW] }),
      baseSettings({ hasInsightsFeature: false }),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/disabled/i);
  });

  it('keeps confirmAction when at least one mutation domain is authorized', () => {
    const result = authorizeToolAccess(
      'confirmAction',
      baseUser({ permissions: [Permission.TASK_CREATE] }),
      baseSettings({ activeTaskProvider: 'LINEAR', hasSlackConnected: false }),
    );

    expect(result.allowed).toBe(true);
  });

  it('filters unauthorized tools out of the exposed tool list', () => {
    const toolNames = filterAuthorizedToolNames(
      ['getMyTasks', 'prepareSendSlackMessage', 'listVercelDeployments'],
      baseUser({ permissions: [Permission.TASK_VIEW] }),
      baseSettings({ hasVercelConnected: false }),
    );

    expect(toolNames).toEqual(['getMyTasks']);
  });
});
