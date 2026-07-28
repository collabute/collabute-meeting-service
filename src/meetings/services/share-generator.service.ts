import { Injectable, Logger } from '@nestjs/common';
import { OpenRouterService } from '../../ai';
import { DEFAULT_CHAT_MODEL } from '../../common/constants';

export interface ShareContent {
  meetingId: string;
  organizationId: string;
  createdBy: string;
  title: string;
  formattedMessage: string;
  summary: string;
  decisions: string[];
  actionItems: string[];
}

interface ShareInput {
  meetingId: string;
  organizationId: string;
  createdBy: string;
  title: string;
  summary: string;
  transcript: string;
  participants: string[];
}

@Injectable()
export class ShareGeneratorService {
  private readonly logger = new Logger(ShareGeneratorService.name);

  constructor(private readonly aiService: OpenRouterService) {}

  async generateShareContent(input: ShareInput): Promise<ShareContent | null> {
    try {
      const text = await this.aiService.generateChatText({
        model: DEFAULT_CHAT_MODEL,
        messages: [
          {
            role: 'system',
            content: `You are Collabute's meeting communications copilot. Generate a concise, polished, share-ready message from meeting data.

Output format (use exactly this structure):
## [Meeting Title]

### Summary
[2-3 sentence overview]

### Key Decisions
- [Decision 1]
- [Decision 2]

### Action Items
- [ ] [Action item 1] — @[assignee if known]
- [ ] [Action item 2]

### Participants
[comma-separated list]

Rules:
- Be concise — this goes into Slack
- Use markdown formatting
- Extract actual decisions and action items from the summary/transcript
- If no decisions or action items, omit that section
- Do NOT invent information not present in the source
- Keep the tone professional, clear, and enterprise-ready
- Do NOT mention confidence, internal reasoning, or analysis mechanics`,
          },
          {
            role: 'user',
            content: `Meeting: ${input.title}
Participants: ${input.participants.join(', ')}

Summary:
${input.summary}

Generate a share-ready message for Slack.`,
          },
        ],
      });

      // Parse decisions and action items from the formatted output
      const decisions = this.extractSection(text, 'Key Decisions');
      const actionItems = this.extractSection(text, 'Action Items');

      return {
        meetingId: input.meetingId,
        organizationId: input.organizationId,
        createdBy: input.createdBy,
        title: input.title,
        formattedMessage: text,
        summary: input.summary,
        decisions,
        actionItems,
      };
    } catch (error) {
      this.logger.error('Failed to generate share content', error);
      return null;
    }
  }

  private extractSection(text: string, heading: string): string[] {
    const regex = new RegExp(`### ${heading}\\n([\\s\\S]*?)(?=###|$)`);
    const match = text.match(regex);
    if (!match) return [];

    return match[1]
      .split('\n')
      .map((line) => line.replace(/^[-*[\] ]+/, '').trim())
      .filter(Boolean);
  }
}
