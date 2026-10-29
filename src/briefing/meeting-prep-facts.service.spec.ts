import { MeetingPrepFactsService } from './meeting-prep-facts.service';

describe('MeetingPrepFactsService memory reads', () => {
  it('reads memory as a background job, so prep does not mark memories used', async () => {
    const gatewayMemory = {
      getMemory: jest.fn().mockResolvedValue({
        systemPromptAddendum: '',
        structuredContext: {},
        confidence: 0,
        sources: [],
        memories: [{ content: 'Acme wants the SOC 2 report before renewal' }],
        userContext: null,
      }),
    };
    const service = new MeetingPrepFactsService({} as never, gatewayMemory as never, {} as never);
    const searchMemory = (
      service as unknown as {
        searchMemory: (
          userId: string,
          organizationId: string,
          company: { domain: string; name: string; attendees: [] },
        ) => Promise<string[]>;
      }
    ).searchMemory.bind(service);

    const lines = await searchMemory('user_1', 'org_1', {
      domain: 'acme.com',
      name: 'Acme',
      attendees: [],
    });

    expect(gatewayMemory.getMemory).toHaveBeenCalledWith({
      userId: 'user_1',
      organizationId: 'org_1',
      intentType: 'qa',
      query: 'Acme acme.com',
      purpose: 'background',
    });
    expect(lines).toEqual(['Acme wants the SOC 2 report before renewal']);
  });
});
