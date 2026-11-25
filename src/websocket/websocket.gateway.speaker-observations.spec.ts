import type { AppWebSocketGateway as AppWebSocketGatewayType } from './websocket.gateway';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));
jest.mock('../meetings/meetings.service', () => ({ MeetingsService: class {} }));
jest.mock('../database', () => ({ DrizzleService: class {}, meetings: {} }));

// oxlint-disable-next-line typescript/no-require-imports -- load after Jest module mocks
const { AppWebSocketGateway } = require('./websocket.gateway') as {
  AppWebSocketGateway: typeof AppWebSocketGatewayType;
};

type Args = ConstructorParameters<typeof AppWebSocketGateway>;

function setup(meeting: Record<string, unknown> | undefined) {
  const limit = jest.fn(async () => (meeting ? [meeting] : []));
  const drizzle = { db: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) } };
  const ownership = { assertLocalFence: jest.fn().mockResolvedValue(undefined) };
  const screenSpeakers = {
    ingest: jest.fn(async (_id: string, events: unknown[]) => events.length),
  };
  const gateway = new AppWebSocketGateway(
    drizzle as unknown as Args[0],
    ...(Array.from({ length: 6 }, () => ({})) as unknown as [
      Args[1],
      Args[2],
      Args[3],
      Args[4],
      Args[5],
      Args[6],
    ]),
    ownership as unknown as Args[7],
    {} as Args[8],
    {} as Args[9],
    {} as Args[10],
    undefined,
    screenSpeakers as unknown as Args[12],
  );
  return { gateway, screenSpeakers, ownership };
}

const client = (data: Record<string, unknown>) => ({ id: 'sock-1', data }) as never;
const now = Date.now();
const payload = (overrides: Record<string, unknown> = {}) => ({
  meetingId: 'meeting-1',
  detector: { app: 'zoom', method: 'accessibility', version: '1.0.0' },
  events: [
    { type: 'PARTICIPANTS', observedAt: now, names: ['Alice', 'Behrooz'], selfName: 'Behrooz' },
    { type: 'ACTIVE_SPEAKERS', observedAt: now + 1, names: ['Alice'], confidence: 0.9 },
  ],
  ...overrides,
});
const owner = { authenticated: true, organizationId: 'org-1' };

describe('AppWebSocketGateway speaker observations', () => {
  it('stores observations for a meeting in progress in the socket organization', async () => {
    const { gateway, screenSpeakers } = setup({
      id: 'meeting-1',
      organizationId: 'org-1',
      status: 'IN_PROGRESS',
    });

    await expect(gateway.handleSpeakerObservations(client(owner), payload())).resolves.toEqual({
      success: true,
      accepted: 2,
    });
    expect(screenSpeakers.ingest).toHaveBeenCalledWith('meeting-1', payload().events);
  });

  it('rejects unauthenticated sockets and other organizations', async () => {
    const { gateway, screenSpeakers } = setup({
      id: 'meeting-1',
      organizationId: 'org-2',
      status: 'IN_PROGRESS',
    });

    await expect(
      gateway.handleSpeakerObservations(client({ authenticated: false }), payload()),
    ).resolves.toMatchObject({ success: false, error: 'Not authenticated' });
    await expect(
      gateway.handleSpeakerObservations(client(owner), payload()),
    ).resolves.toMatchObject({
      success: false,
      error: 'Meeting not found',
    });
    expect(screenSpeakers.ingest).not.toHaveBeenCalled();
  });

  it('requires the capture ownership lease on a fenced meeting, like audio chunks', async () => {
    const meeting = {
      id: 'meeting-1',
      organizationId: 'org-1',
      status: 'IN_PROGRESS',
      captureOccurrenceId: 'occurrence-1',
    };
    const { gateway, screenSpeakers, ownership } = setup(meeting);
    const provenance = { surface: 'DESKTOP' };
    const fence = { ownershipId: 'own-1', generation: 2, leaseToken: 'x'.repeat(32) };

    await expect(
      gateway.handleSpeakerObservations(
        client({ ...owner, captureProvenance: provenance }),
        payload(),
      ),
    ).resolves.toMatchObject({ success: false });
    expect(screenSpeakers.ingest).not.toHaveBeenCalled();

    await expect(
      gateway.handleSpeakerObservations(
        client({ ...owner, captureProvenance: provenance }),
        payload({ ownership: fence }),
      ),
    ).resolves.toMatchObject({ success: true });
    expect(ownership.assertLocalFence).toHaveBeenCalledWith(
      expect.objectContaining({ occurrenceId: 'occurrence-1', meetingId: 'meeting-1', fence }),
    );
  });

  it('rejects malformed batches and meetings that are not in progress', async () => {
    const { gateway, screenSpeakers } = setup({
      id: 'meeting-1',
      organizationId: 'org-1',
      status: 'PROCESSING',
    });

    await expect(
      gateway.handleSpeakerObservations(
        client(owner),
        payload({
          events: [
            {
              type: 'ACTIVE_SPEAKERS',
              observedAt: now,
              names: ['alice@example.com'],
              confidence: 1,
            },
          ],
        }),
      ),
    ).resolves.toMatchObject({ success: false, error: 'Invalid speaker observations' });
    await expect(
      gateway.handleSpeakerObservations(client(owner), payload()),
    ).resolves.toMatchObject({
      success: false,
      error: 'Meeting is not in progress',
    });
    expect(screenSpeakers.ingest).not.toHaveBeenCalled();
  });
});
