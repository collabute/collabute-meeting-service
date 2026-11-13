import { DeepgramClient } from '@deepgram/sdk';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEEPGRAM_PRERECORDED_DIARIZATION } from './deepgram-diarization-options';
import type { DeepgramTranscriptionResult, DiarizedSegment } from './transcription.types';

interface DeepgramResponse {
  results?: {
    channels: Array<{
      alternatives: Array<{
        transcript?: string;
        words?: Array<{
          word: string;
          start: number;
          end: number;
          confidence: number;
          speaker?: number;
        }>;
      }>;
      detected_language?: string;
    }>;
    utterances?: Array<{
      start: number;
      end: number;
      transcript: string;
      speaker?: number;
      confidence: number;
      words?: Array<{
        word: string;
        start: number;
        end: number;
        confidence: number;
        speaker?: number;
      }>;
    }>;
  };
  metadata?: {
    duration?: number;
  };
}

interface TranscriptionOptions {
  language?: string;
  /** Per-request timeout; the SDK default is 60 s. */
  timeoutSeconds?: number;
  abortSignal?: AbortSignal;
}

@Injectable()
export class DeepgramService {
  private readonly logger = new Logger(DeepgramService.name);
  private readonly client: DeepgramClient | null;

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('DEEPGRAM_API_KEY');
    if (!apiKey) {
      this.logger.warn('DEEPGRAM_API_KEY not configured');
      this.client = null;
    } else {
      this.client = new DeepgramClient({ apiKey });
    }
  }

  isAvailable(): boolean {
    return this.client !== null;
  }

  async transcribe(
    audioBuffer: Buffer,
    options?: TranscriptionOptions,
  ): Promise<DeepgramTranscriptionResult> {
    if (!this.client) {
      throw new BadRequestException('Deepgram not configured');
    }

    this.logger.log('Starting Deepgram transcription with diarization');

    try {
      const response = await this.client.listen.v1.media.transcribeFile(
        audioBuffer,
        {
          model: 'nova-3',
          language: options?.language ?? 'multi',
          smart_format: true,
          ...DEEPGRAM_PRERECORDED_DIARIZATION,
          punctuate: true,
          utterances: true,
          // Keep customer meeting audio out of Deepgram's Model Improvement Program.
          mip_opt_out: true,
        },
        {
          ...(options?.timeoutSeconds ? { timeoutInSeconds: options.timeoutSeconds } : {}),
          ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {}),
        },
      );

      return this.parseResponse(response as DeepgramResponse);
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Deepgram transcription failed: ${message}`);
      throw new InternalServerErrorException(`Deepgram transcription failed: ${message}`);
    }
  }

  async transcribeUrl(
    audioUrl: string,
    options?: TranscriptionOptions,
  ): Promise<DeepgramTranscriptionResult> {
    if (!this.client) {
      throw new BadRequestException('Deepgram not configured');
    }

    this.logger.log('Starting Deepgram URL transcription with diarization');

    try {
      const response = await this.client.listen.v1.media.transcribeUrl(
        {
          url: audioUrl,
          model: 'nova-3',
          language: options?.language ?? 'multi',
          smart_format: true,
          ...DEEPGRAM_PRERECORDED_DIARIZATION,
          punctuate: true,
          utterances: true,
          // Keep customer meeting audio out of Deepgram's Model Improvement Program.
          mip_opt_out: true,
        },
        {
          ...(options?.timeoutSeconds ? { timeoutInSeconds: options.timeoutSeconds } : {}),
          ...(options?.abortSignal ? { abortSignal: options.abortSignal } : {}),
        },
      );

      return this.parseResponse(response as DeepgramResponse);
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Deepgram URL transcription failed: ${message}`);
      throw new InternalServerErrorException(`Deepgram URL transcription failed: ${message}`);
    }
  }

  private parseResponse(response: DeepgramResponse): DeepgramTranscriptionResult {
    const channel = response.results?.channels[0];
    const alternative = channel?.alternatives[0];

    if (!alternative) {
      this.logger.warn('[Deepgram] No transcription results returned');
      return {
        text: '',
        segments: [],
        language: 'en',
        duration: 0,
        speakerCount: 0,
      };
    }

    const segments = this.extractDiarizedSegments(alternative, response.results?.utterances);
    const speakerSet = new Set(segments.map((s) => s.speaker));

    const result = {
      text: alternative.transcript ?? '',
      segments,
      language: channel?.detected_language ?? 'en',
      duration: response.metadata?.duration ?? 0,
      speakerCount: speakerSet.size,
    };

    this.logger.log(
      `[Deepgram] Transcription complete - Duration: ${result.duration.toFixed(1)}s, Speakers: ${result.speakerCount}, Segments: ${segments.length}, Language: ${result.language}`,
    );

    if (segments.length > 0) {
      const preview = segments.slice(0, 3);
      preview.forEach((seg, i) => {
        const truncatedText = seg.text.length > 100 ? `${seg.text.substring(0, 100)}...` : seg.text;
        this.logger.log(`[Deepgram] Segment ${i + 1}: [${seg.speaker}] "${truncatedText}"`);
      });
      if (segments.length > 3) {
        this.logger.log(`[Deepgram] ... and ${segments.length - 3} more segments`);
      }
    }

    return result;
  }

  private extractDiarizedSegments(
    alternative: {
      transcript?: string;
      words?: Array<{
        word: string;
        start: number;
        end: number;
        confidence: number;
        speaker?: number;
      }>;
    },
    utterances?: Array<{
      start: number;
      end: number;
      transcript: string;
      speaker?: number;
      confidence: number;
      words?: Array<{
        word: string;
        start: number;
        end: number;
        confidence: number;
        speaker?: number;
      }>;
    }>,
  ): DiarizedSegment[] {
    if (utterances && utterances.length > 0) {
      return utterances.map((utterance) => ({
        text: utterance.transcript,
        startTime: utterance.start,
        endTime: utterance.end,
        speaker: `Speaker ${utterance.speaker ?? 0}`,
        confidence: utterance.confidence,
        words: utterance.words?.map((w) => ({
          word: w.word,
          start: w.start,
          end: w.end,
          confidence: w.confidence,
          speaker: `Speaker ${w.speaker ?? utterance.speaker ?? 0}`,
        })),
      }));
    }

    const words = alternative.words ?? [];
    if (words.length === 0) {
      return [];
    }

    const segments: DiarizedSegment[] = [];
    let currentSegment: DiarizedSegment | null = null;

    for (const word of words) {
      const speaker = `Speaker ${word.speaker ?? 0}`;

      if (!currentSegment || currentSegment.speaker !== speaker) {
        if (currentSegment) {
          segments.push(currentSegment);
        }
        currentSegment = {
          text: word.word,
          startTime: word.start,
          endTime: word.end,
          speaker,
          confidence: word.confidence,
          words: [
            {
              word: word.word,
              start: word.start,
              end: word.end,
              confidence: word.confidence,
              speaker,
            },
          ],
        };
      } else {
        currentSegment.text += ` ${word.word}`;
        currentSegment.endTime = word.end;
        currentSegment.confidence = (currentSegment.confidence + word.confidence) / 2;
        currentSegment.words?.push({
          word: word.word,
          start: word.start,
          end: word.end,
          confidence: word.confidence,
          speaker,
        });
      }
    }

    if (currentSegment) {
      segments.push(currentSegment);
    }

    return segments;
  }
}
