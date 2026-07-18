import { Injectable, Logger } from '@nestjs/common';
import { inngest } from './inngest.client';
import type { MeetingProcessingData } from './inngest.types';

@Injectable()
export class InngestService {
  private readonly logger = new Logger(InngestService.name);
  readonly client = inngest;

  async triggerMeetingProcessing(data: MeetingProcessingData): Promise<void> {
    this.logger.log(`Triggering meeting processing: ${data.meetingId}`);
    this.logger.debug(`Inngest base URL: ${process.env.INNGEST_BASE_URL || 'default'}`);
    try {
      const result = await this.client.send({
        // Normal finalization remains meeting-scoped. A canonical Recall
        // revision gets its own durable idempotency key, so a later revision
        // cannot be silently deduplicated behind an earlier one.
        id: `meeting-processing:${data.meetingId}:${data.reindexRevisionId ?? 'current'}`,
        name: 'meeting/processing.started',
        data,
      });
      this.logger.log(`Inngest event sent successfully: ${JSON.stringify(result)}`);
    } catch (error) {
      this.logger.error(`Failed to send Inngest event: ${error}`);
      throw error;
    }
  }
}
