import { TaskDestinationService } from './task-destination.service';

describe('TaskDestinationService', () => {
  const drizzle = {
    db: {
      select: jest.fn(),
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function mockDestination(destination: string | undefined) {
    drizzle.db.select.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue(
            destination ? [{ defaultTaskDestination: destination }] : [],
          ),
        }),
      }),
    });
  }

  it('returns Collabute when that is the org default', async () => {
    mockDestination('COLLABUTE');
    const service = new TaskDestinationService(drizzle as never);

    await expect(
      service.resolveExecutionProvider('org-1', {
        isLinearConnected: true,
        isJiraConnected: true,
      }),
    ).resolves.toBe('COLLABUTE');
  });

  it('returns Linear when org prefers Linear and it is connected', async () => {
    mockDestination('LINEAR');
    const service = new TaskDestinationService(drizzle as never);

    await expect(
      service.resolveExecutionProvider('org-1', {
        isLinearConnected: true,
        isJiraConnected: false,
      }),
    ).resolves.toBe('LINEAR');
  });

  it('falls back to Collabute when the preferred external provider is disconnected', async () => {
    mockDestination('JIRA');
    const service = new TaskDestinationService(drizzle as never);

    await expect(
      service.resolveExecutionProvider('org-1', {
        isLinearConnected: true,
        isJiraConnected: false,
      }),
    ).resolves.toBe('COLLABUTE');
  });
});
