import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';

interface WhisperResult {
  text: string;
  language: string;
  duration: number;
  confidence: number | null;
  segments: Array<{
    text: string;
    start: number;
    end: number;
    confidence?: number;
  }>;
}

@Injectable()
export class WhisperService {
  private readonly logger = new Logger(WhisperService.name);
  private readonly openai: OpenAI;

  constructor(private readonly configService: ConfigService) {
    this.openai = new OpenAI({
      apiKey: this.configService.get<string>('OPENAI_API_KEY'),
    });
  }

  async transcribe(audioBuffer: Buffer): Promise<WhisperResult> {
    this.logger.log(`Transcribing audio buffer of ${audioBuffer.length} bytes`);

    // Create a fresh ArrayBuffer copy to avoid SharedArrayBuffer compatibility issues
    const arrayBuffer = new ArrayBuffer(audioBuffer.length);
    const view = new Uint8Array(arrayBuffer);
    for (let i = 0; i < audioBuffer.length; i++) {
      view[i] = audioBuffer[i];
    }
    const file = new File([arrayBuffer], 'audio.webm', { type: 'audio/webm' });

    const response = await this.openai.audio.transcriptions.create({
      file,
      model: 'whisper-1',
      response_format: 'verbose_json',
      timestamp_granularities: ['segment'],
    });

    const result = response as unknown as {
      text: string;
      language: string;
      duration: number;
      segments?: Array<{
        text: string;
        start: number;
        end: number;
        avg_logprob?: number;
      }>;
    };

    return {
      text: result.text,
      language: result.language,
      duration: result.duration,
      confidence: null,
      segments:
        result.segments?.map((seg) => ({
          text: seg.text,
          start: seg.start,
          end: seg.end,
          confidence: seg.avg_logprob ? Math.exp(seg.avg_logprob) : undefined,
        })) ?? [],
    };
  }
}
