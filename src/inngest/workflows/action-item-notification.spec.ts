import { buildActionItemNotification } from './action-item-notification';
import type { DetectedAction } from '../../meetings/lib/detected-action.types';

function makeAction(title: string, quote: string): DetectedAction {
  return {
    id: `action-${title}`,
    meetingId: 'meeting-1',
    intent: 'COMMITMENT',
    confidence: 0.9,
    routing: 'DIRECT',
    status: 'PENDING',
    span: { segmentId: 'seg-1', startTime: 0, endTime: 5, quote },
    proposal: { kind: 'CREATE_TASK', title },
    createdAt: new Date().toISOString(),
  };
}

describe('buildActionItemNotification', () => {
  it('returns null when there are no detected actions (no noisy "0 action items" notification)', () => {
    expect(buildActionItemNotification([], 'Sprint Planning')).toBeNull();
  });

  it('uses singular phrasing for exactly one action', () => {
    const actions = [makeAction('Send the proposal', 'I will send the proposal tomorrow')];

    const result = buildActionItemNotification(actions, 'Sprint Planning');

    expect(result).not.toBeNull();
    expect(result?.title).toBe('1 action item detected in Sprint Planning');
    expect(result?.metadata.actions).toEqual([
      { title: 'Send the proposal', quote: 'I will send the proposal tomorrow' },
    ]);
  });

  it('uses plural phrasing and maps every action for multiple detections', () => {
    const actions = [
      makeAction('Send the proposal', 'I will send the proposal tomorrow'),
      makeAction('Follow up with design', 'Let us follow up with design next week'),
    ];

    const result = buildActionItemNotification(actions, 'Sprint Planning');

    expect(result?.title).toBe('2 action items detected in Sprint Planning');
    expect(result?.metadata.actions).toEqual([
      { title: 'Send the proposal', quote: 'I will send the proposal tomorrow' },
      { title: 'Follow up with design', quote: 'Let us follow up with design next week' },
    ]);
  });

  it('falls back to "your meeting" when no title is available', () => {
    const actions = [makeAction('Send the proposal', 'quote')];

    const result = buildActionItemNotification(actions, undefined);

    expect(result?.title).toBe('1 action item detected in your meeting');
  });
});
