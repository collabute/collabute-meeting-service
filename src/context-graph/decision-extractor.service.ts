import { Injectable, Logger } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { embed, generateText, Output } from 'ai';
import { z } from 'zod';
import { VercelAiService, type LlmAnalyticsContext } from '../ai/vercel-ai.service';
import { ContextGraphPublisherService } from './context-graph-publisher.service';
import {
  DEFAULT_CHAT_MODEL,
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
} from '../common/constants';
import { GatewayMemoryClient } from '../common';
import { resolveTranscriptCitation } from '../meetings/lib/resolve-transcript-citation';

// Zod schema for decision extraction
const DecisionSchema = z.object({
  title: z.string(),
  description: z.string(),
  decisionType: z.enum(['technical', 'process', 'resource', 'strategic']),
  confidence: z.number().min(0).max(1),
  madeByLabel: z.string().optional(),
  agreedByLabels: z.array(z.string()).optional(),
  reasoning: z.string(),
});

const DecisionsResponseSchema = z.object({
  decisions: z.array(DecisionSchema),
});

interface TranscriptSegment {
  id?: string;
  text: string;
  speakerLabel?: string;
  startTime: number;
  endTime: number;
}

interface ExtractedDecision {
  title: string;
  description: string;
  decisionType: 'technical' | 'process' | 'resource' | 'strategic';
  confidence: number;
  madeByLabel?: string;
  agreedByLabels?: string[];
  reasoning: string;
  sourceQuote?: string;
  sourceSegmentId?: string;
  sourceStartTime?: number;
  sourceEndTime?: number;
}

interface DecisionExtractionResult {
  decisions: ExtractedDecision[];
  processingTime: number;
}

interface ParticipantMapping {
  speakerLabel: string;
  userId?: string;
  displayName?: string;
}

interface ExistingDecision {
  id: string;
  title: string;
  description: string;
  decisionType: string;
  sourceType: string;
  madeAt: string;
}

@Injectable()
export class DecisionExtractorService {
  private readonly logger = new Logger(DecisionExtractorService.name);
  private readonly model = DEFAULT_CHAT_MODEL;
  private readonly embeddingModel = DEFAULT_EMBEDDING_MODEL;

  constructor(
    private readonly aiService: VercelAiService,
    private readonly contextGraphPublisher: ContextGraphPublisherService,
    private readonly gatewayMemory: GatewayMemoryClient,
  ) {}

  private buildDecisionAnalyticsContext(
    meetingId: string,
    organizationId: string,
    userId?: string,
    properties?: Record<string, unknown>,
  ): LlmAnalyticsContext {
    return {
      distinctId: userId,
      traceId: `meeting_${meetingId}_decision_extraction`,
      groups: { organization: organizationId },
      privacyMode: true,
      properties: {
        aiSurface: 'meeting-decision-extraction',
        meetingId,
        ...properties,
      },
    };
  }

  isAvailable(): boolean {
    return this.aiService.isAvailable();
  }

  async extractDecisions(
    meetingId: string,
    organizationId: string,
    segments: TranscriptSegment[],
    participantMapping?: ParticipantMapping[],
    userId?: string,
    beforePublish?: () => Promise<void>,
  ): Promise<DecisionExtractionResult> {
    if (!this.aiService.isAvailable()) {
      this.logger.warn('Decision extraction unavailable - AI not configured');
      return { decisions: [], processingTime: 0 };
    }

    const startTime = Date.now();

    // Build transcript text with speaker labels
    const transcriptText = segments
      .map((s) => `[${s.speakerLabel || 'Unknown'}]: ${s.text}`)
      .join('\n');

    if (transcriptText.length < 100) {
      this.logger.debug('Transcript too short for decision extraction');
      return { decisions: [], processingTime: Date.now() - startTime };
    }

    // Fetch existing decisions and org memory context in parallel
    const [existingDecisions, memoryContext] = await Promise.all([
      this.fetchExistingDecisions(organizationId),
      userId
        ? this.gatewayMemory.getMemory({
            userId,
            organizationId,
            intentType: 'decision_extraction',
            meetingId,
            purpose: 'background',
          })
        : Promise.resolve({
            systemPromptAddendum: '',
            structuredContext: {},
            confidence: 0,
            sources: [],
          }),
    ]);

    try {
      // Build deduplication section for prompt
      let dedupSection = '';
      if (existingDecisions.length > 0) {
        dedupSection = `

## IMPORTANT: Avoid Duplicates
These decisions already exist in the organization - do NOT re-extract them:
${existingDecisions.map((d) => `- "${d.title}": ${d.description.slice(0, 100)}`).join('\n')}

If you see a decision similar to any of the above, skip it.
`;
      }

      // Build org context section with explicit guidance for terminology and framework
      let orgContextSection = '';
      if (memoryContext.systemPromptAddendum) {
        orgContextSection = `

## Organizational Context
${memoryContext.systemPromptAddendum}

Use this context to:
- Recognize domain-specific terminology as decision language
- Align decision categories with the org's existing decision type distribution
- Adjust confidence thresholds based on the org's decision-making patterns
`;
      }

      if (!this.aiService.getGateway()) {
        this.logger.warn('OpenRouter not available for decision extraction');
        return { decisions: [], processingTime: Date.now() - startTime };
      }

      const prompt = `Analyze this meeting transcript and extract ONLY clear, explicit decisions.

A DECISION is:
- Explicit commitment: "Let's go with X", "We decided to Y", "Agreed, we'll Z"
- Resolved discussion: "So the plan is...", "Final decision is..."
- Delegation: "You'll handle X", "I'll take care of Y"

NOT a decision:
- Suggestions without agreement ("Maybe we should...")
- Questions ("Should we consider...?")
- Observations ("It seems like X is working")
- General discussion without resolution

For each decision provide:
1. title: Clear, action-oriented (2-8 words) — e.g., "Use PostgreSQL for User Data"
2. description: What was decided and any constraints mentioned
3. decisionType: technical | process | resource | strategic
4. confidence: 0.0-1.0 (0.9+ = explicit agreement, 0.7-0.9 = strong implication, 0.5-0.7 = soft commitment)
5. madeByLabel: Speaker who proposed/stated the decision
6. agreedByLabels: Speakers who explicitly agreed
7. reasoning: One sentence on why this qualifies as a decision

If no clear decisions, return an empty decisions array.${dedupSection}${orgContextSection}
Meeting transcript:
${transcriptText.slice(0, 15000)}`;

      const { output } = await generateText({
        model: this.aiService.getLanguageModel(
          this.model,
          this.buildDecisionAnalyticsContext(meetingId, organizationId, userId, {
            phase: 'extract_decisions',
          }),
        ),
        messages: [{ role: 'user', content: prompt }],
        output: Output.object({ schema: DecisionsResponseSchema }),
      });

      if (!output || !output.decisions) {
        this.logger.warn('AI did not return decisions');
        return { decisions: [], processingTime: Date.now() - startTime };
      }

      const validDecisions = (output.decisions as ExtractedDecision[]).map(
        (decision) => {
          const citation = resolveTranscriptCitation({
            quote: `${decision.title} ${decision.description} ${decision.reasoning}`,
            segments,
          });

          if (!citation) {
            return decision;
          }

          return {
            ...decision,
            sourceQuote: citation.highlightText,
            sourceSegmentId: citation.sourceSegmentId ?? undefined,
            sourceStartTime: citation.sourceStartTime,
            sourceEndTime: citation.sourceEndTime,
          };
        },
      );

      // Generate embeddings in parallel for all decisions
      const embeddingResults = await Promise.all(
        validDecisions.map((d) =>
          this.generateEmbedding(
            `${d.title}: ${d.description}`,
            this.buildDecisionAnalyticsContext(meetingId, organizationId, userId, {
              phase: 'decision_embedding',
            }),
          ),
        ),
      );

      // Publish each decision to the context graph
      for (let i = 0; i < validDecisions.length; i++) {
        const decision = validDecisions[i];
        const embedding = embeddingResults[i];
        const decisionId = createId();

        // Map speaker labels to user IDs if available
        const madeByUserId = this.mapSpeakerToUser(decision.madeByLabel, participantMapping);
        const agreedByUserIds = (decision.agreedByLabels || [])
          .map((label) => this.mapSpeakerToUser(label, participantMapping))
          .filter((id): id is string => id !== undefined);

        await beforePublish?.();
        await this.contextGraphPublisher.publishDecisionExtracted({
          id: decisionId,
          organizationId,
          title: decision.title,
          description: decision.description,
          decisionType: decision.decisionType,
          confidence: decision.confidence,
          embedding: embedding.length > 0 ? embedding : undefined,
          sourceType: 'meeting',
          sourceId: meetingId,
          madeByUserId,
          agreedByUserIds: agreedByUserIds.length > 0 ? agreedByUserIds : undefined,
          sourceQuote: decision.sourceQuote,
          sourceSegmentId: decision.sourceSegmentId,
          sourceStartTime: decision.sourceStartTime,
          sourceEndTime: decision.sourceEndTime,
        });

        this.logger.log(
          `Extracted decision "${decision.title}" with confidence ${decision.confidence}`,
        );
      }

      return {
        decisions: validDecisions,
        processingTime: Date.now() - startTime,
      };
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        error.name === 'SupersededMeetingProcessingError'
      ) {
        throw error;
      }
      this.logger.error('Decision extraction failed', error);
      return { decisions: [], processingTime: Date.now() - startTime };
    }
  }

  private mapSpeakerToUser(
    speakerLabel: string | undefined,
    mapping: ParticipantMapping[] | undefined,
  ): string | undefined {
    if (!speakerLabel || !mapping) return undefined;

    const participant = mapping.find(
      (p) =>
        p.speakerLabel.toLowerCase() === speakerLabel.toLowerCase() ||
        p.displayName?.toLowerCase() === speakerLabel.toLowerCase(),
    );

    return participant?.userId;
  }

  private async fetchExistingDecisions(organizationId: string): Promise<ExistingDecision[]> {
    const gatewayUrl = process.env.API_GATEWAY_URL;
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;

    if (!gatewayUrl || !serviceKey) {
      this.logger.debug('Gateway URL or service key not configured, skipping dedup check');
      return [];
    }

    try {
      const response = await fetch(`${gatewayUrl}/internal/context/existing-decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': serviceKey,
        },
        body: JSON.stringify({
          organizationId,
          timeWindowDays: 30,
          limit: 20,
        }),
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        this.logger.warn(`Failed to fetch existing decisions: ${response.status}`);
        return [];
      }

      const data = (await response.json()) as { decisions: ExistingDecision[] };
      this.logger.debug(`Fetched ${data.decisions.length} existing decisions for deduplication`);

      return data.decisions;
    } catch (error) {
      this.logger.warn(
        `Failed to fetch existing decisions: ${error instanceof Error ? error.message : 'Unknown'}`,
      );
      return [];
    }
  }

  private async generateEmbedding(
    text: string,
    analytics?: LlmAnalyticsContext,
  ): Promise<number[]> {
    try {
      const truncatedText = text.slice(0, 8000);

      const { embedding } = await embed({
        model: this.aiService.getEmbeddingModel(this.embeddingModel, analytics),
        value: truncatedText,
        providerOptions: { openai: { dimensions: EMBEDDING_DIMENSIONS } },
      });

      return embedding;
    } catch (error) {
      this.logger.error('Failed to generate decision embedding:', error);
      return [];
    }
  }
}
