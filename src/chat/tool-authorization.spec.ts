import { Permission } from '../common/guards/permissions.guard';
import {
  authorizeToolAccess,
  filterAuthorizedToolNames,
  type OrganizationToolSettings,
  type ToolAuthorizationUserContext,
} from './tool-authorization';

const baseUser = (
  overrides: Partial<ToolAuthorizationUserContext> = {},
): ToolAuthorizationUserContext => ({
  organizationId: 'org_1',
  role: 'member',
  permissions: [],
  ...overrides,
});

const baseSettings = (
  overrides: Partial<OrganizationToolSettings> = {},
): OrganizationToolSettings => ({
  activeTaskProvider: 'LINEAR',
  hasSlackConnected: true,
  hasTeamsConnected: true,
  hasVercelConnected: true,
  hasPosthogConnected: true,
  hasNotionConnected: true,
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

  it('allows Slack reads when Slack is disconnected so tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'searchSlackMessages',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasSlackConnected: false }),
    );

    expect(result.allowed).toBe(true);
  });

  it('allows Slack mutations when Slack is disconnected so prepare tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'prepareSendSlackMessage',
      baseUser({ permissions: [Permission.INTEGRATION_CONFIGURE] }),
      baseSettings({ hasSlackConnected: false }),
    );

    expect(result.allowed).toBe(true);
  });

  it('allows task reads when no task provider is connected so tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'getMyTasks',
      baseUser({ permissions: [Permission.TASK_VIEW] }),
      baseSettings({ activeTaskProvider: null }),
    );

    expect(result.allowed).toBe(true);
  });

  it('allows task mutations when no task provider is connected so prepare tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'prepareCreateTask',
      baseUser({ permissions: [Permission.TASK_CREATE] }),
      baseSettings({ activeTaskProvider: null }),
    );

    expect(result.allowed).toBe(true);
  });

  it('still denies task reads when task view permission is missing', () => {
    const result = authorizeToolAccess(
      'getMyTasks',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ activeTaskProvider: null }),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/permission to view tasks/i);
  });

  it('allows Vercel reads when Vercel is disconnected so tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'listVercelDeployments',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasVercelConnected: false }),
    );

    expect(result.allowed).toBe(true);
  });

  it('allows Vercel billing reads when Vercel is disconnected so tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'summarizeVercelBilling',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasVercelConnected: false, hasVercelBillingAccess: true }),
    );

    expect(result.allowed).toBe(true);
  });

  it('still denies Vercel billing reads when billing access is disabled', () => {
    const result = authorizeToolAccess(
      'summarizeVercelBilling',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasVercelConnected: true, hasVercelBillingAccess: false }),
    );

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/billing tools are disabled/i);
  });

  it('allows PostHog reads when PostHog is disconnected so tools can return connect prompts', () => {
    const result = authorizeToolAccess(
      'posthogAskAnalytics',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({ hasPosthogConnected: false }),
    );

    expect(result.allowed).toBe(true);
  });

  it('allows Gmail reads when Gmail is disconnected so the user receives a connect prompt', () => {
    const result = authorizeToolAccess(
      'gmailSearchMessages',
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings(),
    );

    expect(result.allowed).toBe(true);
  });

  it.each(['webSearch', 'fetchWebPage'])(
    'allows the read-only %s tool without a connected integration',
    (toolName) => {
      const result = authorizeToolAccess(
        toolName,
        baseUser(),
        baseSettings({
          hasSlackConnected: false,
          hasTeamsConnected: false,
          hasVercelConnected: false,
          hasPosthogConnected: false,
          hasNotionConnected: false,
        }),
      );

      expect(result.allowed).toBe(true);
    },
  );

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

  it('allows members to read but not modify the company brain', () => {
    expect(
      authorizeToolAccess(
        'searchCompanyBrain',
        baseUser({ permissions: [Permission.ORG_VIEW] }),
        baseSettings(),
      ).allowed,
    ).toBe(true);
    expect(
      authorizeToolAccess(
        'prepareCompanyBrainIngestion',
        baseUser({ permissions: [Permission.ORG_VIEW] }),
        baseSettings(),
      ),
    ).toMatchObject({
      allowed: false,
      reason: expect.stringMatching(/admins|modify/i),
    });
  });

  it('allows organization admins to prepare and confirm company-brain writes', () => {
    const admin = baseUser({
      role: 'admin',
      permissions: [Permission.ORG_VIEW, Permission.ORG_UPDATE],
    });

    expect(authorizeToolAccess('prepareCompanyBrainIngestion', admin, baseSettings()).allowed).toBe(
      true,
    );
    expect(authorizeToolAccess('confirmAction', admin, baseSettings()).allowed).toBe(true);
  });

  it('does not treat an empty legacy permission array as company-brain write access', () => {
    const member = baseUser({ role: 'member', permissions: [] });

    expect(
      authorizeToolAccess('prepareCompanyBrainIngestion', member, baseSettings()).allowed,
    ).toBe(false);
  });

  it('filters unauthorized tools out of the exposed tool list', () => {
    const toolNames = filterAuthorizedToolNames(
      ['getMyTasks', 'prepareSendSlackMessage', 'listVercelDeployments'],
      baseUser({ permissions: [Permission.TASK_VIEW] }),
      baseSettings({ hasVercelConnected: false }),
    );

    expect(toolNames).toEqual(['getMyTasks']);
  });

  it('keeps disconnected integration tools in the exposed tool list so they can return connect prompts', () => {
    const toolNames = filterAuthorizedToolNames(
      ['searchSlackMessages', 'listVercelDeployments', 'posthogAskAnalytics'],
      baseUser({ permissions: [Permission.INTEGRATION_VIEW] }),
      baseSettings({
        hasSlackConnected: false,
        hasVercelConnected: false,
        hasPosthogConnected: false,
      }),
    );

    expect(toolNames).toEqual([
      'searchSlackMessages',
      'listVercelDeployments',
      'posthogAskAnalytics',
    ]);
  });

  it('keeps task tools in the exposed tool list without a task provider', () => {
    const toolNames = filterAuthorizedToolNames(
      ['fetchWorkspaceContext', 'getMyTasks', 'getOverdueTasks', 'prepareCreateTask'],
      baseUser({ permissions: [Permission.TASK_VIEW, Permission.TASK_CREATE] }),
      baseSettings({ activeTaskProvider: null }),
    );

    expect(toolNames).toEqual([
      'fetchWorkspaceContext',
      'getMyTasks',
      'getOverdueTasks',
      'prepareCreateTask',
    ]);
  });
});
