import { Injectable, Logger } from '@nestjs/common';
import { inngest } from './inngest.client';
import { meetingProcessingStarted } from './inngest.events';
import type { MeetingProcessingData } from './inngest.types';
import { MeetingProcessingOutboxAcknowledger } from './meeting-processing-enqueue';
import { meetingProcessingOutboxModeFromEnv } from './meeting-processing-config';

@Injectable()
export class InngestService {
  private readonly logger = new Logger(InngestService.name);
  readonly client = inngest;

  constructor(private readonly outbox?: MeetingProcessingOutboxAcknowledger) {}

  async dispatchMeetingProcessing(data: MeetingProcessingData): Promise<void> {
    const mode = meetingProcessingOutboxModeFromEnv();
    if (mode === 'outbox') return;
    await this.triggerMeetingProcessing(data);
    if (mode !== 'direct') return;
    if (!this.outbox) {
      throw new Error('Meeting processing outbox acknowledger is unavailable');
    }
    const acknowledged = await this.outbox.acknowledgeDeliveredGeneration(
      {
        organizationId: data.organizationId,
        meetingId: data.meetingId,
        processingGeneration: data.processingGeneration ?? 0,
      },
      new Date(),
    );
    if (!acknowledged) {
      throw new Error('Meeting processing direct delivery acknowledgement failed');
    }
  }

  async triggerMeetingProcessing(data: MeetingProcessingData): Promise<void> {
    this.logger.log(`Triggering meeting processing: ${data.meetingId}`);
    this.logger.debug(`Inngest base URL: ${process.env.INNGEST_BASE_URL || 'default'}`);
    const eventData: MeetingProcessingData = {
      meetingId: data.meetingId,
      organizationId: data.organizationId,
      ...(data.processingGeneration !== undefined
        ? { processingGeneration: data.processingGeneration }
        : {}),
      ...(data.reindexRevisionId ? { reindexRevisionId: data.reindexRevisionId } : {}),
    };
    try {
      const result = await this.client.send({
        ...meetingProcessingStarted.create(eventData),
        id: `meeting-processing:${data.meetingId}:${data.processingGeneration ?? 0}`,
      });
      this.logger.log(`Inngest event sent successfully: ${JSON.stringify(result)}`);
    } catch (error) {
      this.logger.error(`Failed to send Inngest event: ${error}`);
      throw error;
    }
  }
}
