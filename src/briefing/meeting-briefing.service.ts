import { Injectable, Logger } from '@nestjs/common';
import { generateText } from 'ai';
import { VercelAiService, type LlmAnalyticsContext } from '../ai';
import { mergeBedrockGatewayProviderOptions } from '../ai/ai-gateway-provider';
import { MEETING_BRIEFING_MODEL } from '../common/constants';
import type { CalendarEvent } from '../database';
import type {
  RelationshipContextResponse,
  RelationshipParticipant,
} from '../common';

/**
 * Result of a generated briefing. `text` is always populated (plain-text
 * fallback). `blocks` is Slack Block Kit; `card` is a Teams adaptive card.
 */
export interface BriefingResult {
  text: string;
  blocks: unknown[];
  card: unknown;
}

export interface GenerateBriefingInput {
  event: CalendarEvent;
  /** Relationship context from the gateway; null/thin -> title-based fallback. */
  relationship: RelationshipContextResponse | null;
  /** Display names of the (non-self) attendees being briefed about. */
  attendeeNames?: string[];
}

/**
 * Phase 1 system prompt (copied verbatim from the design spec). No tools.
 */
const BRIEFING_SYSTEM_PROMPT = `You are a friendly, sharp meeting-prep assistant for Collabute. About ten minutes before a meeting starts, you send the user a short, warm heads-up so they walk in prepared.

Read the meeting title and infer its theme and type (e.g. 1:1, sales/renewal call, interview, kickoff, review, external partnership, standup). Tailor the prep to that type.

Ground every specific claim only in the context provided — never invent meetings, names, decisions, tasks, or facts about people. If the context is thin, keep it brief and lean on the meeting title and obvious prep for that meeting type.

Write like a helpful colleague: friendly, concise, skimmable, no corporate filler. Use:
- one short opening line naming what the meeting is and why it matters,
- 2–4 bullets of the most useful specifics (open items with these people, recent shared decisions, relevant topics, anything to follow up on, what to prepare),
- a light, encouraging closing nudge.

Never exceed ~120 words. Never include a bullet you cannot support from the context.`;

@Injectable()
export class MeetingBriefingService {
  private readonly logger = new Logger(MeetingBriefingService.name);

  constructor(private readonly aiService: VercelAiService) {}

  /**
   * Generate a pre-meeting briefing (plain text + Slack blocks + Teams card).
   * Best-effort: on any model/availability failure returns a grounded
   * title-based fallback instead of throwing, so the cron is never broken.
   */
  async generate(input: GenerateBriefingInput): Promise<BriefingResult> {
    const { event, relationship } = input;
    const isThin = !relationship || relationship.thin;

    let text: string;
    try {
      if (this.aiService.isAvailable()) {
        const contextBlock = this.buildContextBlock(input);
        const analytics: LlmAnalyticsContext = {
          distinctId: event.userId,
          traceId: `meeting_briefing_${event.id}`,
          properties: {
            eventId: event.id,
            thin: isThin,
          },
          ...(event.organizationId
            ? { groups: { organization: event.organizationId } }
            : {}),
        };

        const result = await generateText({
          model: this.aiService.getLanguageModel(MEETING_BRIEFING_MODEL, analytics),
          instructions: BRIEFING_SYSTEM_PROMPT,
          prompt: contextBlock,
          providerOptions: mergeBedrockGatewayProviderOptions(),
        });

        text = result.text?.trim() || this.fallbackText(event);
      } else {
        text = this.fallbackText(event);
      }
    } catch (error) {
      this.logger.warn(
        `Briefing generation failed for event=${event.id}; using fallback`,
        error,
      );
      text = this.fallbackText(event);
    }

    return {
      text,
      blocks: this.buildSlackBlocks(event, text),
      card: this.buildTeamsCard(event, text),
    };
  }

  /**
   * Build a compact, structured context block for the model: meeting title,
   * start time, attendees, per-participant shared history, and the user's own
   * open items. Only grounded facts are included.
   */
  private buildContextBlock(input: GenerateBriefingInput): string {
    const { event, relationship, attendeeNames } = input;
    const lines: string[] = [];

    lines.push(`Meeting title: ${event.title}`);
    lines.push(`Starts at: ${event.startTime.toISOString()}`);

    const names =
      attendeeNames && attendeeNames.length > 0
        ? attendeeNames
        : relationship?.participants.map((p) => p.name || p.email) ?? [];
    if (names.length > 0) {
      lines.push(`Other attendees: ${names.join(', ')}`);
    } else {
      lines.push('Other attendees: (none identified)');
    }

    if (relationship && !relationship.thin) {
      // The requesting user's own relevant open items.
      const self = relationship.self;
      if (self.recentMeetings.length > 0) {
        lines.push('');
        lines.push('Your recent related meetings:');
        for (const m of self.recentMeetings.slice(0, 5)) {
          lines.push(`- ${m.title}${m.summary ? ` — ${m.summary}` : ''}`);
        }
      }
      if (self.openTasks.length > 0) {
        lines.push('');
        lines.push('Your open tasks:');
        for (const t of self.openTasks.slice(0, 5)) {
          lines.push(`- ${t.title} [${t.status}${t.priority ? `, ${t.priority}` : ''}]`);
        }
      }

      // Per-participant shared history.
      for (const p of relationship.participants) {
        const block = this.formatParticipant(p);
        if (block) {
          lines.push('');
          lines.push(block);
        }
      }
    } else {
      lines.push('');
      lines.push(
        'No meaningful shared history is available. Base the prep on the meeting title and type only.',
      );
    }

    return lines.join('\n');
  }

  private formatParticipant(p: RelationshipParticipant): string | null {
    const parts: string[] = [];
    const header = `${p.name || p.email}${p.isInternalUser ? ' (teammate)' : ''}:`;

    if (p.sharedMeetings.length > 0) {
      parts.push(
        `  Shared meetings: ${p.sharedMeetings
          .slice(0, 3)
          .map((m) => m.title)
          .join('; ')}`,
      );
    }
    if (p.jointDecisions.length > 0) {
      parts.push(
        `  Joint decisions: ${p.jointDecisions
          .slice(0, 3)
          .map((d) => d.title)
          .join('; ')}`,
      );
    }
    if (p.openSharedTasks.length > 0) {
      parts.push(
        `  Open shared tasks: ${p.openSharedTasks
          .slice(0, 3)
          .map((t) => `${t.title} [${t.status}]`)
          .join('; ')}`,
      );
    }
    if (p.commonTopics.length > 0) {
      parts.push(`  Common topics: ${p.commonTopics.map((t) => t.name).join(', ')}`);
    }
    if (p.knownContext) {
      parts.push(`  Context: ${p.knownContext}`);
    }

    if (parts.length === 0) {
      return `${header} no shared history yet.`;
    }
    return [header, ...parts].join('\n');
  }

  /**
   * Grounded, title-based prep nudge used when context is thin/null or the model
   * is unavailable. Never empty.
   */
  private fallbackText(event: CalendarEvent): string {
    const time = event.startTime.toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    });
    return [
      `Heads up — "${event.title}" starts at ${time}.`,
      'Take a minute to skim the agenda, jot the one outcome you want, and have any relevant notes or links handy.',
      "You've got this.",
    ].join(' ');
  }

  /** Slack Block Kit rendering: header + section + optional Join button. */
  private buildSlackBlocks(event: CalendarEvent, text: string): unknown[] {
    const blocks: unknown[] = [
      {
        type: 'header',
        text: {
          type: 'plain_text',
          text: this.truncate(`Prep: ${event.title}`, 150),
          emoji: true,
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text,
        },
      },
    ];

    if (event.meetingUrl) {
      blocks.push({
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Join', emoji: true },
            url: event.meetingUrl,
            style: 'primary',
          },
        ],
      });
    }

    return blocks;
  }

  /** Teams adaptive-card equivalent: title + body + optional Join action. */
  private buildTeamsCard(event: CalendarEvent, text: string): unknown {
    const body: unknown[] = [
      {
        type: 'TextBlock',
        text: `Prep: ${event.title}`,
        weight: 'Bolder',
        size: 'Medium',
        wrap: true,
      },
      {
        type: 'TextBlock',
        text,
        wrap: true,
      },
    ];

    const actions: unknown[] = [];
    if (event.meetingUrl) {
      actions.push({
        type: 'Action.OpenUrl',
        title: 'Join',
        url: event.meetingUrl,
      });
    }

    return {
      type: 'AdaptiveCard',
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      version: '1.4',
      body,
      ...(actions.length > 0 ? { actions } : {}),
    };
  }

  private truncate(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }
}
