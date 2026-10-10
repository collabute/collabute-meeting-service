import { ConflictException, NotFoundException } from '@nestjs/common';
import { MeetingActionsService } from './meeting-actions.service';

function service(updated: unknown[], existing: unknown[]) {
  const drizzle = {
    db: {
      update: jest.fn(() => ({
        set: jest.fn(() => ({
          where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(updated) })),
        })),
      })),
      select: jest.fn(() => ({
        from: jest.fn(() => ({ where: jest.fn().mockResolvedValue(existing) })),
      })),
    },
  };
  return new MeetingActionsService(drizzle as never);
}

describe('MeetingActionsService.setStatus', () => {
  it('will not reopen an action that already ran', async () => {
    await expect(
      service([], [{ status: 'EXECUTED' }]).setStatus('meeting_1', 'act_1', 'org_1', 'PENDING'),
    ).rejects.toThrow(new ConflictException('This action has already run'));
  });

  it('will not change an action while it is running', async () => {
    await expect(
      service([], [{ status: 'DISPATCHING' }]).setStatus(
        'meeting_1',
        'act_1',
        'org_1',
        'DISMISSED',
      ),
    ).rejects.toThrow(new ConflictException('This action is running'));
  });

  it('404s for an unknown action', async () => {
    await expect(
      service([], []).setStatus('meeting_1', 'act_1', 'org_1', 'DISMISSED'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
