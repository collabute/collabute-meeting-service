import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { embed } from 'ai';
import { openai } from '@ai-sdk/openai';
import { VercelAiService } from './vercel-ai.service';

export interface AiProcessingResult {
  cleanedText: string;
  summary: string;
  title: string;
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

  async processTranscript(
    rawTranscript: string,
    calendarEventTitle?: string,
  ): Promise<AiProcessingResult> {
    if (!this.vercelAi.isAvailable()) {
      throw new Error('AI service not configured');
    }

    this.logger.log('Starting AI processing of transcript');

    // Run cleaning, summary, and title generation in parallel
    const [cleanedText, summary, title] = await Promise.all([
      this.cleanTranscript(rawTranscript),
      this.generateSummary(rawTranscript),
      this.generateTitle(rawTranscript, calendarEventTitle),
    ]);

    // Generate embedding from cleaned text
    const embedding = await this.generateEmbedding(cleanedText);

    this.logger.log(
      `AI processing complete: title="${title}", summary=${summary.length} chars, cleaned=${cleanedText.length} chars, embedding=${embedding.length} dims`,
    );

    return {
      cleanedText,
      summary,
      title,
      embedding,
      aiModel: this.model,
      embeddingModel: this.embeddingModel,
    };
  }

  private async cleanTranscript(rawTranscript: string): Promise<string> {
    const prompt = `Clean this meeting transcript. Output only the cleaned transcript.

RULES:
1. Remove filler words: um, uh, like, you know, basically, actually, literally, so, right, I mean
2. Remove false starts and immediate self-corrections
3. Fix obvious grammar errors without changing meaning
4. Preserve speaker labels but remove timestamps
5. Maintain original meaning—do not paraphrase or summarize
6. Keep technical terms, proper nouns, and numbers unchanged

OUTPUT: The cleaned transcript only. No commentary, no explanations.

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
    const prompt = `Summarize this meeting transcript.

STRUCTURE (use markdown):
## Topics Discussed
- 2-4 bullet points of main topics

## Decisions Made
- List decisions explicitly stated (omit section if none)

## Action Items
- List commitments with owner if mentioned (omit section if none)

## Key Takeaways
- 1-2 sentences on outcomes or conclusions

RULES:
1. Only include information explicitly in the transcript
2. Do not infer or speculate
3. Omit sections with no content rather than writing "None"
4. 150-250 words maximum
5. No preamble or meta-commentary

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

  private async generateTitle(
    rawTranscript: string,
    calendarEventTitle?: string,
  ): Promise<string> {
    const prompt = `Generate a concise, descriptive title for this meeting.

RULES:
1. 3-6 words maximum
2. Capture the main topic or purpose of the meeting
3. Use active, specific language (e.g., "Q4 Budget Review" not "Meeting About Budget")
4. No generic words like "Meeting", "Discussion", "Call" unless essential
5. Capitalize like a title (Title Case)
6. If the transcript is too short or unclear, use the calendar event title if provided
${calendarEventTitle ? `\nCALENDAR EVENT TITLE (use as fallback or reference): ${calendarEventTitle}` : ''}

OUTPUT: Only the title, nothing else. No quotes, no explanation.

Transcript:
${rawTranscript.slice(0, 8000)}`;

    try {
      const title = await this.vercelAi.generateChatText({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
      });
      // Clean up: remove quotes, trim, ensure reasonable length
      const cleanedTitle = title.replace(/^["']|["']$/g, '').trim().slice(0, 100);
      return cleanedTitle || calendarEventTitle || 'Untitled Meeting';
    } catch (error) {
      this.logger.error('Failed to generate title:', error);
      return calendarEventTitle || 'Untitled Meeting';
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
