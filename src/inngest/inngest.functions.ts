import type { TranscriptionService } from '../transcription';
import type { DrizzleService } from '../database';
import { createMeetingProcessorWorkflow } from './workflows/meeting-processor.workflow';

export interface InngestDependencies {
  transcription: TranscriptionService;
  drizzle: DrizzleService;
}

export function createInngestFunctions(deps: InngestDependencies) {
  return [createMeetingProcessorWorkflow(deps)];
}
