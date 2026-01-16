import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { embed } from 'ai';
import { openai } from '@ai-sdk/openai';
import { VercelAiService } from './vercel-ai.service';

export interface AiProcessingResult {
  cleanedText: string;
  summary: string;
  embedding: number[];
  aiModel: string;
  embeddingModel: string;
}

@Injectable()
export class MeetingAiService {
  private readonly logger = new Logger(MeetingAiService.name);
  private readonly model = 'groq/gpt-oss-120b';
  private readonly embeddingModel = 'text-embedding-3-small';

  constructor(
    private readonly vercelAi: VercelAiService,
    private readonly configService: ConfigService,
  ) {}

  isAvailable(): boolean {
    return this.vercelAi.isAvailable();
  }

  async processTranscript(rawTranscript: string): Promise<AiProcessingResult> {
    if (!this.vercelAi.isAvailable()) {
      throw new Error('AI service not configured');
    }

    this.logger.log('Starting AI processing of transcript');

    // Run cleaning and summary generation in parallel
    const [cleanedText, summary] = await Promise.all([
      this.cleanTranscript(rawTranscript),
      this.generateSummary(rawTranscript),
    ]);

    // Generate embedding from cleaned text
    const embedding = await this.generateEmbedding(cleanedText);

    this.logger.log(
      `AI processing complete: summary=${summary.length} chars, cleaned=${cleanedText.length} chars, embedding=${embedding.length} dims`,
    );

    return {
      cleanedText,
      summary,
      embedding,
      aiModel: this.model,
      embeddingModel: this.embeddingModel,
    };
  }

  private async cleanTranscript(rawTranscript: string): Promise<string> {
    const prompt = `Clean this meeting transcript by:
1. Remove filler words (um, uh, like, you know, basically, actually, literally, so, right)
2. Fix obvious grammar mistakes
3. Remove false starts and repetitions
4. Keep the speaker labels and timestamps intact
5. Preserve the original meaning and context

Return ONLY the cleaned transcript, nothing else.

Transcript:
${rawTranscript}`;

    try {
      const cleanedText = await this.vercelAi.generateChatText({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
      });
      return cleanedText;
    } catch (error) {
      this.logger.error('Failed to clean transcript:', error);
      // Return original on failure
      return rawTranscript;
    }
  }

  private async generateSummary(rawTranscript: string): Promise<string> {
    const prompt = `Generate a concise meeting summary from this transcript.

Include:
- Main topics discussed (2-4 bullet points)
- Key decisions made (if any)
- Action items mentioned (if any)
- Important conclusions

Keep it brief (150-250 words max). Use markdown formatting.

Transcript:
${rawTranscript}`;

    try {
      const summary = await this.vercelAi.generateChatText({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.5,
      });
      return summary;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : '';
      this.logger.error(`Failed to generate summary: ${errorMessage}`);
      this.logger.error(`Summary error stack: ${errorStack}`);
      return 'Summary generation failed.';
    }
  }

  private async generateEmbedding(text: string): Promise<number[]> {
    const openaiApiKey = this.configService.get<string>('OPENAI_API_KEY');

    if (!openaiApiKey) {
      this.logger.warn('OPENAI_API_KEY not configured, skipping embedding');
      return [];
    }

    try {
      // Limit input for embedding model (max ~8000 tokens)
      const truncatedText = text.slice(0, 30000);

      const { embedding } = await embed({
        model: openai.embedding(this.embeddingModel),
        value: truncatedText,
      });

      return embedding;
    } catch (error) {
      this.logger.error('Failed to generate embedding:', error);
      return [];
    }
  }
}
