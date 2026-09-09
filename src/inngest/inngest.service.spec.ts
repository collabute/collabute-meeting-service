jest.mock('./inngest.client', () => ({
  inngest: { send: jest.fn().mockResolvedValue({ ids: ['event-1'] }) },
}));

import { inngest } from './inngest.client';
import { InngestService } from './inngest.service';

describe('InngestService', () => {
  const originalOutboxMode = process.env.MEETING_PROCESSING_OUTBOX_MODE;

  afterEach(() => {
    jest.clearAllMocks();
    if (originalOutboxMode === undefined) {
      delete process.env.MEETING_PROCESSING_OUTBOX_MODE;
    } else {
      process.env.MEETING_PROCESSING_OUTBOX_MODE = originalOutboxMode;
    }
  });

  it('uses a stable meeting event id so finalization can be safely re-dispatched', async () => {
    const service = new InngestService();
    const inputWithPrivateText = {
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 3,
      evidenceSnippet: 'private transcript-derived text',
    };

    await service.triggerMeetingProcessing(inputWithPrivateText);

    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'meeting-processing:meeting-1:3',
        name: 'meeting/processing.started',
        data: expect.objectContaining({
          meetingId: 'meeting-1',
          organizationId: 'org-1',
          processingGeneration: 3,
        }),
      }),
    );
    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({
          evidenceSnippet: expect.anything(),
        }),
      }),
    );
  });

  it('uses the processing generation id for canonical reindexing', async () => {
    const service = new InngestService();

    await service.triggerMeetingProcessing({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 4,
      reindexRevisionId: 'revision-2',
    });

    expect(inngest.send).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'meeting-processing:meeting-1:4',
        name: 'meeting/processing.started',
        data: expect.objectContaining({
          meetingId: 'meeting-1',
          organizationId: 'org-1',
          processingGeneration: 4,
          reindexRevisionId: 'revision-2',
        }),
      }),
    );
  });

  it('acknowledges the exact generation after successful direct delivery', async () => {
    process.env.MEETING_PROCESSING_OUTBOX_MODE = 'direct';
    const outbox = {
      acknowledgeDeliveredGeneration: jest.fn().mockResolvedValue(true),
    };
    const service = new InngestService(outbox as never);

    await service.dispatchMeetingProcessing({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 5,
    });

    expect(outbox.acknowledgeDeliveredGeneration).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        meetingId: 'meeting-1',
        processingGeneration: 5,
      },
      expect.any(Date),
    );
  });

  it('leaves the outbox row pending when direct delivery fails', async () => {
    process.env.MEETING_PROCESSING_OUTBOX_MODE = 'direct';
    const outbox = {
      acknowledgeDeliveredGeneration: jest.fn(),
    };
    const service = new InngestService(outbox as never);
    jest.mocked(inngest.send).mockRejectedValueOnce(new Error('unavailable'));

    await expect(
      service.dispatchMeetingProcessing({
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        processingGeneration: 6,
      }),
    ).rejects.toThrow('unavailable');
    expect(outbox.acknowledgeDeliveredGeneration).not.toHaveBeenCalled();
  });

  it('keeps worker delivery active in dual mode without acknowledging inline', async () => {
    process.env.MEETING_PROCESSING_OUTBOX_MODE = 'dual';
    const outbox = {
      acknowledgeDeliveredGeneration: jest.fn(),
    };
    const service = new InngestService(outbox as never);

    await service.dispatchMeetingProcessing({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 7,
    });

    expect(inngest.send).toHaveBeenCalled();
    expect(outbox.acknowledgeDeliveredGeneration).not.toHaveBeenCalled();
  });

  it('uses worker-only delivery in outbox mode', async () => {
    process.env.MEETING_PROCESSING_OUTBOX_MODE = 'outbox';
    const outbox = {
      acknowledgeDeliveredGeneration: jest.fn(),
    };
    const service = new InngestService(outbox as never);

    await service.dispatchMeetingProcessing({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      processingGeneration: 8,
    });

    expect(inngest.send).not.toHaveBeenCalled();
    expect(outbox.acknowledgeDeliveredGeneration).not.toHaveBeenCalled();
  });
});
