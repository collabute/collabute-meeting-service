import { createMeetingProcessorWorkflow } from './meeting-processor.workflow';

describe('meeting-processor workflow', () => {
  it('exports createMeetingProcessorWorkflow', () => {
    expect(typeof createMeetingProcessorWorkflow).toBe('function');
  });
});
