jest.mock('./inngest.client', () => ({
  inngest: { send: jest.fn().mockResolvedValue({ ids: ['event-1'] }) },
}));

import { inngest } from './inngest.client';
import { InngestService } from './inngest.service';

describe('InngestService', () => {
  it('uses a stable meeting event id so finalization can be safely re-dispatched', async () => {
    const service = new InngestService();

    await service.triggerMeetingProcessing({ meetingId: 'meeting-1', organizationId: 'org-1' });

    expect(inngest.send).toHaveBeenCalledWith({
      id: 'meeting-processing:meeting-1:current',
      name: 'meeting/processing.started',
      data: { meetingId: 'meeting-1', organizationId: 'org-1' },
    });
  });

  it('uses an opaque revision-scoped idempotency key for canonical reindexing', async () => {
    const service = new InngestService();

    await service.triggerMeetingProcessing({
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      reindexRevisionId: 'revision-2',
    });

    expect(inngest.send).toHaveBeenCalledWith({
      id: 'meeting-processing:meeting-1:revision-2',
      name: 'meeting/processing.started',
      data: {
        meetingId: 'meeting-1',
        organizationId: 'org-1',
        reindexRevisionId: 'revision-2',
      },
    });
  });
});
