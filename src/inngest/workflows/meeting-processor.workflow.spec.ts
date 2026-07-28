jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

import { createMeetingProcessorWorkflow } from './meeting-processor.workflow';

describe('meeting-processor workflow', () => {
  it('exports createMeetingProcessorWorkflow', () => {
    expect(typeof createMeetingProcessorWorkflow).toBe('function');
  });

  it('keeps a transcript-ready meeting completable when optional action detection fails', async () => {
    const invokedSteps: string[] = [];
    const deps = {
      actionDetector: {
        isAvailable: () => true,
        detectActions: jest.fn().mockRejectedValue(new Error('provider rejected action schema')),
      },
      drizzle: {
        db: {
          select: () => ({
            from: () => ({
              where: async () => [
                {
                  id: 'segment_1',
                  text: 'We will send the plan tomorrow.',
                  startTime: 0,
                  endTime: 3,
                  speakerLabel: 'Speaker 1',
                },
              ],
            }),
          }),
        },
      },
    };
    const workflow = createMeetingProcessorWorkflow(deps as never) as unknown as {
      fn: (input: Record<string, unknown>) => Promise<{
        meetingId: string;
        status: 'completed' | 'failed';
      }>;
    };
    const stepResults: Record<string, unknown> = {
      transcribe: {
        id: 'transcription_1',
        fullText: 'We will send the plan tomorrow.',
        wordCount: 7,
      },
      'get-meeting-info': { title: 'Launch planning', createdBy: 'user_1' },
      'mark-transcript-ready': { title: 'Launch planning', createdBy: 'user_1' },
      'stream-overview': {
        title: 'Launch planning',
        summary: 'The team agreed to send the plan.',
        aiModel: 'test-model',
      },
      'background-enrichment': null,
      'get-background-meeting-info': { title: 'Launch planning', createdBy: 'user_1' },
      'analyze-quality': null,
      'update-status-completed': { title: 'Launch planning', createdBy: 'user_1' },
      'ensure-share-token': null,
    };
    const step = {
      run: async (name: string, callback: () => Promise<unknown>) => {
        invokedSteps.push(name);
        if (name === 'detect-smart-actions') {
          return callback();
        }
        return stepResults[name];
      },
    };

    const result = await workflow.fn({
      event: {
        data: {
          meetingId: 'meeting_1',
          organizationId: 'organization_1',
        },
      },
      step,
    });

    expect(result).toMatchObject({ meetingId: 'meeting_1', status: 'completed' });
    expect(invokedSteps).toContain('update-status-completed');
    expect(invokedSteps).not.toContain('mark-failed');
  });
});
