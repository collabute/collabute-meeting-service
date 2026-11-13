import { DeepgramService } from './deepgram.service';

const mockTranscribeFile = jest.fn();
const mockTranscribeUrl = jest.fn();

jest.mock('@deepgram/sdk', () => ({
  DeepgramClient: jest.fn().mockImplementation(() => ({
    listen: {
      v1: {
        media: {
          transcribeFile: mockTranscribeFile,
          transcribeUrl: mockTranscribeUrl,
        },
      },
    },
  })),
}));

describe('DeepgramService', () => {
  const configMock = {
    get: jest.fn((key: string) => (key === 'DEEPGRAM_API_KEY' ? 'test-key' : undefined)),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('parses v5 prerecorded file responses with diarized utterances', async () => {
    mockTranscribeFile.mockResolvedValue({
      results: {
        channels: [
          {
            alternatives: [{ transcript: 'Hello team', words: [] }],
            detected_language: 'en',
          },
        ],
        utterances: [
          {
            start: 0,
            end: 1.2,
            transcript: 'Hello team',
            speaker: 0,
            confidence: 0.95,
          },
        ],
      },
      metadata: { duration: 1.2 },
    });

    const service = new DeepgramService(configMock as never);
    const result = await service.transcribe(Buffer.from('audio'));

    expect(mockTranscribeFile).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        model: 'nova-3',
        diarize_model: 'latest',
        mip_opt_out: true,
      }),
      {},
    );
    expect(result.text).toBe('Hello team');
    expect(result.speakerCount).toBe(1);
    expect(result.segments[0]?.speaker).toBe('Speaker 0');
  });

  it('passes diarize_model to v5 URL transcription', async () => {
    mockTranscribeUrl.mockResolvedValue({
      results: {
        channels: [{ alternatives: [{ transcript: '', words: [] }] }],
      },
      metadata: { duration: 0 },
    });

    const service = new DeepgramService(configMock as never);
    await service.transcribeUrl('https://example.com/audio.wav');

    expect(mockTranscribeUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.com/audio.wav',
        diarize_model: 'latest',
        mip_opt_out: true,
      }),
      {},
    );
  });

  it('passes the timeout and abort signal to URL transcription', async () => {
    mockTranscribeUrl.mockResolvedValue({
      results: {
        channels: [{ alternatives: [{ transcript: '', words: [] }] }],
      },
      metadata: { duration: 0 },
    });
    const abort = new AbortController();

    const service = new DeepgramService(configMock as never);
    await service.transcribeUrl('https://example.com/audio.wav', {
      timeoutSeconds: 150,
      abortSignal: abort.signal,
    });

    expect(mockTranscribeUrl).toHaveBeenCalledWith(expect.anything(), {
      timeoutInSeconds: 150,
      abortSignal: abort.signal,
    });
  });
});
