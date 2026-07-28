import { ConfigService } from '@nestjs/config';
import { PosthogLogsService } from './posthog-logs.service';

describe('PosthogLogsService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('encodes integer and fractional numeric attributes using their matching OTLP types', async () => {
    const configService = {
      get: jest.fn((key: string, fallback: string) => {
        if (key === 'POSTHOG_PROJECT_API_KEY') return 'phc_test';
        if (key === 'POSTHOG_HOST') return 'https://us.i.posthog.com';
        return fallback;
      }),
    } as unknown as ConfigService;
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 200,
      }),
    );
    const service = new PosthogLogsService(configService);

    service.info('soniox_transcript_final', {
      speakerCount: 2,
      confidence: 0.94,
      invalidMetric: Number.NaN,
    });
    await service.flush();
    await service.onModuleDestroy();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const request = fetchSpy.mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body)) as {
      resourceLogs: Array<{
        scopeLogs: Array<{
          logRecords: Array<{
            attributes: Array<{
              key: string;
              value: {
                stringValue?: string;
                intValue?: string;
                doubleValue?: number;
              };
            }>;
          }>;
        }>;
      }>;
    };
    const attributes = body.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]?.attributes ?? [];

    expect(attributes).toEqual(
      expect.arrayContaining([
        { key: 'speakerCount', value: { intValue: '2' } },
        { key: 'confidence', value: { doubleValue: 0.94 } },
        { key: 'invalidMetric', value: { stringValue: 'NaN' } },
      ]),
    );
  });
});
