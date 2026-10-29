import { Injectable, Logger, Optional } from '@nestjs/common';
import { embed, generateText, Output } from 'ai';
import { z } from 'zod';
import { createId } from '@paralleldrive/cuid2';
import { VercelAiService, type LlmAnalyticsContext } from './vercel-ai.service';
import { PosthogAnalyticsService } from './posthog-analytics.service';
import {
  DEFAULT_CHAT_MODEL,
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
} from '../common/constants';
import { GatewayMemoryClient } from '../common';
import { OrganizationTranscriptionPolicyService } from '../transcription/organization-transcription-policy.service';

// Zod schema for topic extraction
const TopicsResponseSchema = z.object({
  topics: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
    }),
  ),
});

export interface ExtractedTopic {
  id: string;
  name: string;
  description: string;
  embedding: number[];
}

export interface AiProcessingResult {
  cleanedText: string;
  summary: string;
  title: string;
  embedding: number[];
  topics: ExtractedTopic[];
  aiModel: string;
  embeddingModel: string;
}

/** Result from fast title+summary generation (Phase 1 - user-facing) */
export interface BriefResult {
  title: string;
  summary: string;
  aiModel: string;
}

export interface BriefStreamResult {
  textStream: AsyncGenerator<string>;
  /** Titles the meeting from the finished summary; call once textStream is drained. */
  generateTitle: (summary: string) => Promise<string>;
  aiModel: string;
}

/** What the title is generated from: the summary when there is one, else the transcript. */
interface TitleSource {
  summary?: string;
  transcript: string;
}

const SUMMARY_FAILED_TEXT = 'Summary generation failed.';

/**
 * Languages the desktop app can be set to (collabute-desktop
 * src/shared/i18n/languages.ts), named as the prompts should write them.
 */
const OVERVIEW_LANGUAGE_NAMES = {
  en: 'English',
  fa: 'Persian (Farsi)',
  ar: 'Arabic',
} as const;

export type OverviewLanguage = keyof typeof OVERVIEW_LANGUAGE_NAMES;

function isOverviewLanguage(value: unknown): value is OverviewLanguage {
  return typeof value === 'string' && Object.hasOwn(OVERVIEW_LANGUAGE_NAMES, value);
}

/**
 * The language to ask for in prompts. Null (nothing saved, no organization
 * default) adds no instruction; a saved English is asked for explicitly so a
 * Persian transcript still gets an English overview.
 */
function overviewLanguageName(language?: OverviewLanguage | null): string | null {
  return language ? OVERVIEW_LANGUAGE_NAMES[language] : null;
}
const MAX_TITLE_LENGTH = 100;
const MAX_TITLE_WORDS = 12;

/**
 * Pulls a usable title out of raw model output. The model sometimes reasons
 * before answering, so take the last line that looks like a title and reject
 * anything that reads like a sentence. Returns '' when nothing qualifies.
 */
export function cleanGeneratedTitle(raw: string): string {
  const lines = raw
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[#>*\-\s]+)/, '')
        .replace(/^title\s*\**\s*:\s*\**\s*/i, '')
        .replace(/^["'“”‘’«»`]+|["'“”‘’«»`*]+$/g, '')
        .replace(/[.。!?؟:]+$/, '')
        .trim(),
    )
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.length <= MAX_TITLE_LENGTH && line.split(/\s+/).length <= MAX_TITLE_WORDS) {
      return line;
    }
  }
  return '';
}

/** Result from background enrichment processing (Phase 2) */
export interface EnrichmentResult {
  cleanedText: string;
  embedding: number[];
  topics: ExtractedTopic[];
  embeddingModel: string;
}

function boundedErrorCategory(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const category = value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 64);
  return category || fallback;
}

function meetingAiErrorMetadata(error: unknown): { errorName: string; errorCode: string } {
  const errorName =
    error instanceof Error ? boundedErrorCategory(error.name, 'ERROR') : 'UNKNOWN_ERROR';
  const rawCode =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return {
    errorName,
    errorCode: boundedErrorCategory(rawCode, errorName),
  };
}

@Injectable()
export class MeetingAiService {
  private readonly logger = new Logger(MeetingAiService.name);
  private readonly model = DEFAULT_CHAT_MODEL;
  private readonly embeddingModel = DEFAULT_EMBEDDING_MODEL;
  private readonly briefMemoryTimeoutMs = 1500;

  constructor(
    private readonly aiService: VercelAiService,
    private readonly analytics: PosthogAnalyticsService,
    private readonly gatewayMemory: GatewayMemoryClient,
    @Optional()
    private readonly transcriptionPolicy?: OrganizationTranscriptionPolicyService,
  ) {}

  /**
   * The meeting owner's app language. The organization's Persian transcription
   * flags only decide when the owner has never saved one. Null means no
   * instruction, so the prompts' English default applies.
   */
  private async getOverviewLanguage(
    ownerId?: string,
    organizationId?: string,
  ): Promise<OverviewLanguage | null> {
    if (ownerId) {
      const saved = await this.gatewayMemory.getUserLanguage(ownerId);
      if (isOverviewLanguage(saved)) return saved;
    }
    if (!organizationId || !this.transcriptionPolicy) return null;
    try {
      return await this.transcriptionPolicy.overviewLanguage(organizationId);
    } catch {
      return null;
    }
  }

  private buildMeetingAnalyticsContext(
    flow: string,
    meetingId?: string,
    userId?: string,
    organizationId?: string,
    properties?: Record<string, unknown>,
  ): LlmAnalyticsContext {
    return {
      distinctId: userId,
      traceId: meetingId ? `meeting_${meetingId}_${flow}` : `meeting_${flow}`,
      groups: organizationId ? { organization: organizationId } : undefined,
      privacyMode: true,
      properties: {
        aiSurface: 'meeting-processing',
        flow,
        meetingId,
        ...properties,
      },
    };
  }

  isAvailable(): boolean {
    return this.aiService.isAvailable();
  }

  /**
   * Fast path: Generate only title and summary in parallel.
   * Used for Phase 1 processing to show results to user quickly.
   */
  async generateBrief(
    rawTranscript: string,
    calendarEventTitle?: string,
    meetingId?: string,
    userId?: string,
    organizationId?: string,
  ): Promise<BriefResult> {
    if (!this.aiService.isAvailable()) {
      throw new Error('AI service not configured');
    }

    this.logger.log('Starting brief generation (title + summary)');

    const trace = this.analytics.createTrace({
      name: 'meeting-brief',
      input: {
        transcriptLength: rawTranscript.length,
        calendarTitleLength: calendarEventTitle?.length ?? 0,
      },
      metadata: { meetingId },
    });

    try {
      const [memoryContext, overviewLanguage] = await Promise.all([
        this.getBriefMemoryContext(userId, organizationId, meetingId),
        this.getOverviewLanguage(userId, organizationId),
      ]);

      const summarySpan = trace?.span({ name: 'generate-summary' });

      // The title is written from the summary, which has read the whole meeting.
      const summary = await this.generateSummary(
        rawTranscript,
        memoryContext.summary,
        this.buildMeetingAnalyticsContext('brief_summary', meetingId, userId, organizationId),
        overviewLanguage,
      );
      summarySpan?.end({ output: { length: summary.length } });

      const titleSpan = trace?.span({ name: 'generate-title' });
      const title = await this.generateTitle(
        { summary, transcript: rawTranscript },
        calendarEventTitle,
        memoryContext.title,
        this.buildMeetingAnalyticsContext('brief_title', meetingId, userId, organizationId),
        overviewLanguage,
      );
      titleSpan?.end({ output: { length: title.length } });

      this.logger.log(`Brief generation complete: summary=${summary.length} chars`);

      trace?.update({
        output: { titleLength: title.length, summaryLength: summary.length },
      });
      this.analytics.flush().catch(() => {});

      return {
        title,
        summary,
        aiModel: this.model,
      };
    } catch (error) {
      trace?.update({ output: meetingAiErrorMetadata(error) });
      this.analytics.flush().catch(() => {});
      throw error;
    }
  }

  /**
   * Fast path streaming brief. The title is generated from the finished summary
   * via `generateTitle`, so it never blocks the summary text stream.
   */
  async streamBrief(
    rawTranscript: string,
    calendarEventTitle?: string,
    meetingId?: string,
    userId?: string,
    organizationId?: string,
  ): Promise<BriefStreamResult> {
    if (!this.aiService.isAvailable()) {
      throw new Error('AI service not configured');
    }

    const [memoryContext, overviewLanguage] = await Promise.all([
      this.getBriefMemoryContext(userId, organizationId, meetingId),
      this.getOverviewLanguage(userId, organizationId),
    ]);
    const generateTitle = (summary: string) =>
      this.generateTitle(
        { summary, transcript: rawTranscript },
        calendarEventTitle,
        memoryContext.title,
        this.buildMeetingAnalyticsContext('brief_title_stream', meetingId, userId, organizationId),
        overviewLanguage,
      );

    return {
      textStream: this.streamSummary(
        rawTranscript,
        memoryContext.summary,
        this.buildMeetingAnalyticsContext('brief_summary_stream', meetingId, userId, organizationId),
        overviewLanguage,
      ),
      generateTitle,
      aiModel: this.model,
    };
  }

  private async getBriefMemoryContext(
    userId?: string,
    organizationId?: string,
    meetingId?: string,
  ): Promise<{ summary: string; title: string }> {
    const empty = { summary: '', title: '' };
    if (!userId || !organizationId) {
      return empty;
    }

    // Briefs only run in the meeting-processor workflow, with no one waiting.
    const loadMemory = Promise.all([
      this.gatewayMemory.getMemory({
        userId,
        organizationId,
        intentType: 'summary',
        meetingId,
        purpose: 'background',
      }),
      this.gatewayMemory.getMemory({
        userId,
        organizationId,
        intentType: 'title',
        meetingId,
        purpose: 'background',
      }),
    ]).then(([summaryMem, titleMem]) => ({
      summary: summaryMem.systemPromptAddendum,
      title: titleMem.systemPromptAddendum,
    }));

    return this.withTimeoutFallback(
      loadMemory,
      this.briefMemoryTimeoutMs,
      empty,
      'brief memory context',
    );
  }

  private async withTimeoutFallback<T>(
    promise: Promise<T>,
    timeoutMs: number,
    fallback: T,
    label: string,
  ): Promise<T> {
    let didTimeout = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const guarded = promise.catch((error) => {
      const category = meetingAiErrorMetadata(error);
      this.logger.warn(
        `Failed to load ${label} (${category.errorName}/${category.errorCode})`,
      );
      return fallback;
    });

    const timeout = new Promise<T>((resolve) => {
      timeoutId = setTimeout(() => {
        didTimeout = true;
        this.logger.warn(`Timed out loading ${label} after ${timeoutMs}ms`);
        resolve(fallback);
      }, timeoutMs);
    });

    try {
      return await Promise.race([guarded, timeout]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      if (didTimeout) {
        guarded.catch(() => fallback);
      }
    }
  }

  /**
   * Background enrichment: Clean transcript, extract topics, generate embeddings.
   * Used for Phase 2 processing after user has been notified.
   */
  async processEnrichment(
    rawTranscript: string,
    meetingId?: string,
    userId?: string,
    organizationId?: string,
  ): Promise<EnrichmentResult> {
    if (!this.aiService.isAvailable()) {
      throw new Error('AI service not configured');
    }

    this.logger.log('Starting background enrichment processing');

    const trace = this.analytics.createTrace({
      name: 'meeting-enrichment',
      input: { transcriptLength: rawTranscript.length },
      metadata: { meetingId },
    });

    try {
      // Fetch memory context for topic extraction
      let topicsMemory = '';
      if (userId && organizationId) {
        // Enrichment runs in the meeting-processor workflow, with no one waiting.
        const topicsMem = await this.gatewayMemory.getMemory({
          userId,
          organizationId,
          intentType: 'topic_extraction',
          meetingId,
          purpose: 'background',
        });
        topicsMemory = topicsMem.systemPromptAddendum;
      }

      const cleanSpan = trace?.span({ name: 'clean-transcript' });
      const topicsSpan = trace?.span({ name: 'extract-topics' });

      const [cleanedText, topics] = await Promise.all([
        this.cleanTranscript(
          rawTranscript,
          this.buildMeetingAnalyticsContext('enrichment_clean', meetingId, userId, organizationId),
        ).then((r) => {
          cleanSpan?.end({ output: { length: r.length } });
          return r;
        }),
        this.extractTopics(
          rawTranscript,
          topicsMemory,
          this.buildMeetingAnalyticsContext('enrichment_topics', meetingId, userId, organizationId),
        ).then((r) => {
          topicsSpan?.end({ output: { topicsCount: r.length } });
          return r;
        }),
      ]);

      // Generate embedding from cleaned text
      const embeddingSpan = trace?.span({ name: 'generate-embedding' });
      const embedding = await this.generateEmbedding(
        cleanedText,
        this.buildMeetingAnalyticsContext(
          'enrichment_embedding',
          meetingId,
          userId,
          organizationId,
        ),
      );
      embeddingSpan?.end({ output: { dimensions: embedding.length } });

      this.logger.log(
        `Enrichment complete: cleaned=${cleanedText.length} chars, embedding=${embedding.length} dims, topics=${topics.length}`,
      );

      trace?.update({
        output: {
          cleanedLength: cleanedText.length,
          embeddingDims: embedding.length,
          topicsCount: topics.length,
        },
      });
      this.analytics.flush().catch(() => {});

      return {
        cleanedText,
        embedding,
        topics,
        embeddingModel: this.embeddingModel,
      };
    } catch (error) {
      trace?.update({ output: meetingAiErrorMetadata(error) });
      this.analytics.flush().catch(() => {});
      throw error;
    }
  }

  async generateSearchEmbedding(text: string): Promise<number[]> {
    return this.generateEmbedding(
      text,
      this.buildMeetingAnalyticsContext('meeting_search_embedding'),
    );
  }

  async processTranscript(
    rawTranscript: string,
    calendarEventTitle?: string,
    meetingId?: string,
    userId?: string,
    organizationId?: string,
  ): Promise<AiProcessingResult> {
    if (!this.aiService.isAvailable()) {
      throw new Error('AI service not configured');
    }

    this.logger.log('Starting AI processing of transcript');

    // Create PostHog trace
    const trace = this.analytics.createTrace({
      name: 'meeting-processing',
      input: {
        transcriptLength: rawTranscript.length,
        calendarTitleLength: calendarEventTitle?.length ?? 0,
      },
      metadata: { meetingId },
    });

    try {
      // Fetch memory context for summary, title, and topic extraction in parallel
      const memoryContext = { summary: '', title: '', topics: '' };
      const overviewLanguage = await this.getOverviewLanguage(userId, organizationId);
      if (userId && organizationId) {
        const [summaryMem, titleMem, topicsMem] = await Promise.all([
          this.gatewayMemory.getMemory({
            userId,
            organizationId,
            intentType: 'summary',
            meetingId,
          }),
          this.gatewayMemory.getMemory({
            userId,
            organizationId,
            intentType: 'title',
            meetingId,
          }),
          this.gatewayMemory.getMemory({
            userId,
            organizationId,
            intentType: 'topic_extraction',
            meetingId,
          }),
        ]);
        memoryContext.summary = summaryMem.systemPromptAddendum;
        memoryContext.title = titleMem.systemPromptAddendum;
        memoryContext.topics = topicsMem.systemPromptAddendum;
      }

      // Run cleaning, summary (then title), and topic extraction in parallel with spans
      const cleanSpan = trace?.span({ name: 'clean-transcript' });
      const summarySpan = trace?.span({ name: 'generate-summary' });
      const topicsSpan = trace?.span({ name: 'extract-topics' });

      const [cleanedText, { summary, title }, topics] = await Promise.all([
        this.cleanTranscript(
          rawTranscript,
          this.buildMeetingAnalyticsContext('transcript_clean', meetingId, userId, organizationId),
        ).then((r) => {
          cleanSpan?.end({ output: { length: r.length } });
          return r;
        }),
        this.generateSummary(
          rawTranscript,
          memoryContext.summary,
          this.buildMeetingAnalyticsContext(
            'transcript_summary',
            meetingId,
            userId,
            organizationId,
          ),
          overviewLanguage,
        ).then(async (summary) => {
          summarySpan?.end({ output: { length: summary.length } });
          const titleSpan = trace?.span({ name: 'generate-title' });
          const title = await this.generateTitle(
            { summary, transcript: rawTranscript },
            calendarEventTitle,
            memoryContext.title,
            this.buildMeetingAnalyticsContext(
              'transcript_title',
              meetingId,
              userId,
              organizationId,
            ),
            overviewLanguage,
          );
          titleSpan?.end({ output: { length: title.length } });
          return { summary, title };
        }),
        this.extractTopics(
          rawTranscript,
          memoryContext.topics,
          this.buildMeetingAnalyticsContext('transcript_topics', meetingId, userId, organizationId),
        ).then((r) => {
          topicsSpan?.end({ output: { topicsCount: r.length } });
          return r;
        }),
      ]);

      // Generate embedding from cleaned text
      const embeddingSpan = trace?.span({ name: 'generate-embedding' });
      const embedding = await this.generateEmbedding(
        cleanedText,
        this.buildMeetingAnalyticsContext(
          'transcript_embedding',
          meetingId,
          userId,
          organizationId,
        ),
      );
      embeddingSpan?.end({ output: { dimensions: embedding.length } });

      this.logger.log(
        `AI processing complete: summary=${summary.length} chars, cleaned=${cleanedText.length} chars, embedding=${embedding.length} dims, topics=${topics.length}`,
      );

      trace?.update({
        output: {
          titleLength: title.length,
          summaryLength: summary.length,
          embeddingDims: embedding.length,
          topicsCount: topics.length,
        },
      });
      this.analytics.flush().catch(() => {});

      return {
        cleanedText,
        summary,
        title,
        embedding,
        topics,
        aiModel: this.model,
        embeddingModel: this.embeddingModel,
      };
    } catch (error) {
      trace?.update({ output: meetingAiErrorMetadata(error) });
      this.analytics.flush().catch(() => {});
      throw error;
    }
  }

  private async cleanTranscript(
    rawTranscript: string,
    analytics?: LlmAnalyticsContext,
  ): Promise<string> {
    const prompt = `Clean this meeting transcript. Output only the cleaned transcript.

RULES:
1. Remove filler words: um, uh, like (when filler), you know, basically, actually, literally, so (when filler), right (when filler), I mean
2. Remove false starts and immediate self-corrections (e.g., "I think we should-- we need to" -> "We need to")
3. Fix obvious grammar errors without changing meaning
4. Preserve speaker labels exactly as-is
5. Remove timestamps but preserve turn structure (one speaker per paragraph)
6. Maintain original meaning — do NOT paraphrase, summarize, or rephrase
7. Keep technical terms, proper nouns, acronyms, and numbers unchanged
8. Preserve emphasis and tone markers ("really important", "absolutely not")
9. If a sentence is unintelligible, keep it as-is rather than guessing

OUTPUT: The cleaned transcript only. No commentary, headers, or explanations.

Transcript:
${rawTranscript}`;

    try {
      const cleanedText = await this.aiService.generateChatText({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        analytics,
      });
      return cleanedText;
    } catch (error) {
      const category = meetingAiErrorMetadata(error);
      this.logger.error(
        `Failed to clean transcript (${category.errorName}/${category.errorCode})`,
      );
      // Return original on failure
      return rawTranscript;
    }
  }

  private async generateSummary(
    rawTranscript: string,
    memoryAddendum?: string,
    analytics?: LlmAnalyticsContext,
    language?: OverviewLanguage | null,
  ): Promise<string> {
    const prompt = this.buildSummaryPrompt(rawTranscript, memoryAddendum, language);

    try {
      const summary = await this.aiService.generateChatText({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        analytics,
      });
      return summary;
    } catch (error) {
      const category = meetingAiErrorMetadata(error);
      this.logger.error(
        `Failed to generate summary (${category.errorName}/${category.errorCode})`,
      );
      return SUMMARY_FAILED_TEXT;
    }
  }

  private async *streamSummary(
    rawTranscript: string,
    memoryAddendum?: string,
    analytics?: LlmAnalyticsContext,
    language?: OverviewLanguage | null,
  ): AsyncGenerator<string> {
    const prompt = this.buildSummaryPrompt(rawTranscript, memoryAddendum, language);
    const stream = this.aiService.streamChatText({
      model: this.model,
      messages: [{ role: 'user', content: prompt }],
      analytics,
    });

    for await (const chunk of stream) {
      yield chunk;
    }
  }

  private async generateTitle(
    source: TitleSource,
    calendarEventTitle?: string,
    memoryAddendum?: string,
    analytics?: LlmAnalyticsContext,
    language?: OverviewLanguage | null,
  ): Promise<string> {
    const prompt = this.buildTitlePrompt(source, calendarEventTitle, memoryAddendum, language);

    try {
      const title = await this.aiService.generateChatText({
        model: this.model,
        messages: [{ role: 'user', content: prompt }],
        analytics,
      });
      return cleanGeneratedTitle(title) || calendarEventTitle || 'Untitled Meeting';
    } catch (error) {
      const category = meetingAiErrorMetadata(error);
      this.logger.error(
        `Failed to generate title (${category.errorName}/${category.errorCode})`,
      );
      return calendarEventTitle || 'Untitled Meeting';
    }
  }

  private buildSummaryPrompt(
    rawTranscript: string,
    memoryAddendum?: string,
    language?: OverviewLanguage | null,
  ): string {
    const languageName = overviewLanguageName(language);
    let contextSection = '';
    if (memoryAddendum) {
      contextSection = `\n\nORGANIZATIONAL CONTEXT (use to align terminology and reference past meetings):\n${memoryAddendum}\n`;
    }

    return `Summarize this meeting transcript into a structured brief.${contextSection}

FORMAT (use markdown):

## Overview
One paragraph (2-3 sentences) capturing what this meeting was about and the key outcome.

## Topics Discussed
- Bullet points of main topics with brief context (not just topic names)

## Decisions Made
- Each decision stated clearly with rationale if mentioned
- Include who made/proposed each decision if identifiable
(Omit this section entirely if no decisions were made)

## Action Items
- [Owner if known] Action description (deadline if mentioned)
(Omit this section entirely if no action items)

## Open Questions
- Unresolved questions or topics deferred to later
(Omit this section entirely if none)

RULES:
1. Only include information explicitly stated in the transcript
2. Omit sections with no content — do not write "None" or "N/A"
3. Scale length to meeting: short (<15 min) ~100 words, medium ~200 words, long (>45 min) ~300 words
4. Use specific language: "Agreed to use PostgreSQL" not "Discussed database options"
5. No preamble ("Here's a summary of...") — start directly with the Overview${
      languageName
        ? `
6. Write the entire brief in ${languageName}, including every section heading, whatever language the transcript is in. Keep people's names, product names, and technical terms as spoken.`
        : ''
    }

Transcript:
${rawTranscript}`;
  }

  private buildTitlePrompt(
    source: TitleSource,
    calendarEventTitle?: string,
    memoryAddendum?: string,
    language?: OverviewLanguage | null,
  ): string {
    // The summary covers the whole meeting in a few hundred words; the
    // transcript is only used when there is no usable summary.
    const summary = source.summary?.trim();
    const content =
      summary && summary !== SUMMARY_FAILED_TEXT
        ? `Meeting summary:\n${summary}`
        : `Transcript:\n${source.transcript}`;

    const languageName = overviewLanguageName(language);
    let contextSection = '';
    if (memoryAddendum) {
      contextSection = `\nNAMING STYLE REFERENCE:\n${memoryAddendum}\nUse these only to match language, casing, and terminology. They describe OTHER meetings: do not reuse their topics, words, or framing unless this meeting is clearly about the same subject.\n`;
    }

    return `Generate a concise, descriptive title for this meeting.

RULES:
1. 3-6 words maximum
2. Capture the PRIMARY topic or decision of the meeting as a whole, not the meeting type and not a remark from the opening minutes
3. Good examples: "Q4 Revenue Forecast Review", "API Auth Architecture Decision", "Sprint 12 Kickoff Planning"
4. Bad examples: "Team Meeting", "Weekly Sync", "Discussion About Things", "Meeting Notes"
${
      languageName
        ? `5. Write the title in ${languageName}${language === 'en' ? ' using Title Case capitalization' : ''}, whatever language the transcript or calendar title is in. Keep names, product names, and technical terms as spoken.`
        : '5. Title Case capitalization'
    }
6. If the content is too short/unclear AND a calendar title exists, refine the calendar title to be more specific
${calendarEventTitle ? `\nCALENDAR EVENT TITLE (use as fallback or refinement source): ${calendarEventTitle}` : ''}${contextSection}

OUTPUT: Only the title on a single line. No quotes, no explanation, no punctuation at the end.

${content}`;
  }

  private async generateEmbedding(
    text: string,
    analytics?: LlmAnalyticsContext,
  ): Promise<number[]> {
    try {
      // Limit input for embedding model (max ~8000 tokens)
      const truncatedText = text.slice(0, 30000);

      const { embedding } = await embed({
        model: this.aiService.getEmbeddingModel(this.embeddingModel, analytics),
        value: truncatedText,
        providerOptions: {
          openai: { dimensions: EMBEDDING_DIMENSIONS },
        },
      });

      return embedding;
    } catch (error) {
      const category = meetingAiErrorMetadata(error);
      this.logger.error(
        `Failed to generate embedding (${category.errorName}/${category.errorCode})`,
      );
      return [];
    }
  }

  private async extractTopics(
    rawTranscript: string,
    memoryAddendum?: string,
    analytics?: LlmAnalyticsContext,
  ): Promise<ExtractedTopic[]> {
    if (!this.aiService.getGateway()) {
      this.logger.warn('OpenRouter not available for topic extraction');
      return [];
    }

    let contextSection = '';
    if (memoryAddendum) {
      contextSection = `\nEXISTING ORG TOPICS (reuse exact names when the same topic appears — avoid duplicates):\n${memoryAddendum}\n`;
    }

    const prompt = `Extract the 2-5 main topics discussed in this meeting transcript.${contextSection}

For each topic provide:
1. name: A concise label (2-4 words, specific not generic)
2. description: What was discussed about this topic and any conclusions (1-2 sentences)

QUALITY RULES:
- "API Rate Limiting Strategy" is a good topic name
- "Technical Discussion" is a bad topic name — too vague
- Prioritize by discussion time and importance
- Only include topics with meaningful discussion (not brief mentions)
- Descriptions must capture the OUTCOME or STATE, not just "was discussed"

If no clear topics, return an empty topics array.

Transcript:
${rawTranscript.slice(0, 15000)}`;

    try {
      const { output } = await generateText({
        model: this.aiService.getLanguageModel(this.model, analytics),
        messages: [{ role: 'user', content: prompt }],
        output: Output.object({ schema: TopicsResponseSchema }),
      });

      if (!output || !output.topics) {
        this.logger.warn('AI did not return topics');
        return [];
      }

      const rawTopics = output.topics;

      // Generate embeddings for each topic in parallel
      const validTopics = rawTopics.slice(0, 5).filter((t) => t.name && t.description);
      const topics = await Promise.all(
        validTopics.map(async (topic) => {
          const embeddingText = `${topic.name}: ${topic.description}`;
          const embedding = await this.generateEmbedding(embeddingText, analytics);
          return {
            id: createId(),
            name: topic.name.trim(),
            description: topic.description.trim(),
            embedding,
          };
        }),
      );

      this.logger.log(`Extracted ${topics.length} topics from transcript`);
      return topics;
    } catch (error) {
      const category = meetingAiErrorMetadata(error);
      this.logger.error(
        `Failed to extract topics (${category.errorName}/${category.errorCode})`,
      );
      return [];
    }
  }
}
