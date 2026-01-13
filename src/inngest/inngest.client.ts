import { Inngest, EventSchemas } from 'inngest';

type Events = {
  'meeting/processing.started': {
    data: {
      meetingId: string;
      organizationId: string;
    };
  };

  'meeting/processing.completed': {
    data: {
      meetingId: string;
      organizationId: string;
      transcriptionId: string;
    };
  };

  'meeting/processing.failed': {
    data: {
      meetingId: string;
      organizationId: string;
      error: string;
    };
  };
};

const isDev = process.env.INNGEST_DEV === '1' || process.env.NODE_ENV === 'development';

export const inngest = new Inngest({
  id: 'collabute-meeting-service',
  schemas: new EventSchemas().fromRecord<Events>(),
  isDev,
  baseUrl: process.env.INNGEST_BASE_URL,
});

export type InngestClient = typeof inngest;
export type InngestEvents = Events;
