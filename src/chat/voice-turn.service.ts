import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output } from 'ai';
import type { z } from 'zod';
import { VercelAiService } from '../ai/vercel-ai.service';
import { FAST_REASONING_OPTIONS, OPENROUTER_CHAT_MODEL } from '../ai/openrouter-provider';
import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';
import {
  buildVoiceMessage,
  connectPromptFrom,
  connectSpokenReply,
  directSpokenReply,
  fallbackSpokenReply,
  MAX_PROGRESS_LINES,
  pendingConfirmationFrom,
  progressLine,
  PROGRESS_GAP_MS,
  SpokenReplySchema,
  stepStatus,
  type VoiceConnectPrompt,
  type VoicePendingConfirmation,
  type VoiceTurnEvent,
  type VoiceTurnInput,
  VoiceDecisionAnswerSchema,
  voiceUntrustedInput,
} from './voice-turn.helpers';

export { VoiceTurnSchema, VoiceDecisionSchema, type VoiceTurnInput } from './voice-turn.helpers';

const SPOKEN_REPLY_PROMPT = `You turn an assistant's written answer into what a voice assistant says out loud.

Rules:
- "spoken": one or two short sentences, at most 30 words. Lead with the result. Add one key detail. End with a short offer only if there is an obvious next step.
- Never read out lists, URLs, IDs, email addresses, code or markdown. Say "it's in your email" or "I've put the details in the app" instead.
- If the answer asks the user to confirm an action, the spoken reply must end with a yes/no question, e.g. "Should I send it?".
- If the answer asks the user to choose, keep the choices in a few words each (at most three), e.g. "Just your two, or all 50?". Never say "which option" without naming them; this may take you past 30 words.
- "title": the result in at most 6 words, e.g. "Sent to Ali" or "3 meetings tomorrow".
- "detail": one short line with the key detail, at most 12 words, may be empty.
- Write in the same language the user spoke.`;

const DECISION_PROMPT = `A voice assistant asked the user to approve something and they answered out loud. Classify the answer.
- "yes": they clearly want it done, even with extra words ("yeah go ahead, they're all old anyway", "sure, cancel them all").
- "no": they clearly don't ("no", "don't", "hold on", "not now", "leave them").
- "other": anything else: a new request, a change to what should happen ("only the first five"), a question, or unclear speech.
Only answer "yes" when it is unambiguous. Their words are speech-to-text and may have small errors.`;

const JOB_DONE_PROMPT = `A background job you ran for the user just ended. Write what a voice assistant says to tell them.

Rules:
- "spoken": one or two short sentences, at most 25 words. Lead with what's ready or done in plain words ("Your status summary is ready", "I drafted three replies"), then the single most useful finding. If it didn't work, say so kindly and that the details are in the app.
- Never read out lists, links, IDs or markdown. Never say "job", "task completed" or "posted here".
- "title": at most 6 words, e.g. "3 replies drafted" or "Status summary ready".
- "detail": at most 12 words with the key finding; may be empty.
- Write in the same language as the request.`;

/**
 * One spoken turn with the agent: runs the normal chat agent headlessly
 * (same tools, routing and memory as typed chat), then condenses the answer
 * into a short spoken reply for the notch and text-to-speech.
 */
@Injectable()
export class VoiceTurnService {
  private readonly logger = new Logger(VoiceTurnService.name);

  constructor(
    private readonly chatService: ChatService,
    private readonly aiService: VercelAiService,
  ) {}

  async *run(
    input: VoiceTurnInput,
    userContext: UserContext,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<VoiceTurnEvent> {
    let conversationId = input.conversationId ?? '';
    let text = '';
    // Only words written after the last tool call are the answer; anything
    // before is the model narrating ("Let me check…"), which reads badly aloud.
    let answer = '';
    let confirmation: VoicePendingConfirmation | null = null;
    let connect: VoiceConnectPrompt | null = null;
    let progressSpoken = 0;
    let lastProgressAt = 0;
    // Where the time goes, logged once per turn: step keys and offsets only.
    const startedAt = Date.now();
    const timeline: string[] = [];
    const mark = (label: string) => timeline.push(`${label}@${Date.now() - startedAt}`);
    let sawText = false;
    let sawReasoning = false;

    for await (const event of this.chatService.streamChat(
      {
        message: buildVoiceMessage(input),
        conversationId: input.conversationId,
      },
      userContext,
      // A spoken turn is a conversation: answer fast rather than think long,
      // in sentences that can be read out as they are.
      // What was on screen is folded into the message: page data, not the user.
      // Only the transcript can ask Flow to ping the user.
      {
        reasoningEffort: 'none',
        spoken: true,
        untrustedInput: voiceUntrustedInput(input),
        userWords: input.transcript,
      },
      abortSignal,
    )) {
      if (event.type === 'conversation_id') {
        const id = event.conversationId ?? event.content;
        if (id) {
          conversationId = id;
          yield { type: 'conversation', conversationId };
        }
      } else if (event.type === 'chunk' && event.content) {
        if (!sawText) mark('first_text');
        sawText = true;
        text += event.content;
        answer += event.content;
      } else if (event.type === 'reasoning') {
        if (!sawReasoning) mark('first_reasoning');
        sawReasoning = true;
      } else if (event.type === 'step' && event.step) {
        mark(`${event.step.key}:${event.step.status}`);
        const status = stepStatus(event.step);
        if (!status) continue;
        yield { type: 'status', text: status };
        // A couple of short lines a turn, spaced out; the desktop drops any
        // that would hold up the answer.
        const now = Date.now();
        const line = progressLine(status, input.transcript);
        if (
          line &&
          progressSpoken < MAX_PROGRESS_LINES &&
          now - lastProgressAt >= PROGRESS_GAP_MS
        ) {
          progressSpoken += 1;
          lastProgressAt = now;
          yield { type: 'say', text: line };
        }
      } else if (event.type === 'tool_call') {
        answer = '';
      } else if (event.type === 'tool_result') {
        confirmation = pendingConfirmationFrom(event.toolResult) ?? confirmation;
        connect = connectPromptFrom(event.toolResult) ?? connect;
      } else if (event.type === 'done' && event.content) {
        mark('done');
        conversationId = event.content;
      } else if (event.type === 'error') {
        mark('error');
        this.logTimeline(timeline, startedAt);
        yield { type: 'error', error: event.error || 'The agent could not answer' };
        return;
      }
    }

    // A missing integration decides what to say: the written answer would
    // just repeat "X isn't connected yet".
    const reply = connect
      ? connectSpokenReply(connect)
      : await this.spokenReply(input.transcript, answer.trim() || text, confirmation !== null);
    mark('reply');
    this.logTimeline(timeline, startedAt);
    yield { type: 'reply', conversationId, text, confirmation, connect, ...reply };
  }

  private logTimeline(timeline: string[], startedAt: number): void {
    this.logger.log(`Voice turn ${Date.now() - startedAt}ms: ${timeline.join(' ')}`);
  }

  /**
   * Reads a spoken answer to a yes/no question ("Should I cancel these 50
   * tasks?"). Short stock answers are matched on the desktop; this handles
   * natural ones. "other" means treat it as a new request.
   */
  async classifyDecision(question: string, transcript: string): Promise<'yes' | 'no' | 'other'> {
    try {
      const { output } = await generateText({
        model: this.aiService.getLanguageModel(OPENROUTER_CHAT_MODEL),
        system: DECISION_PROMPT,
        messages: [
          {
            role: 'user',
            content: `The assistant asked: ${JSON.stringify(question)}\nThe user answered: ${JSON.stringify(transcript)}`,
          },
        ],
        output: Output.object({ schema: VoiceDecisionAnswerSchema }),
        providerOptions: FAST_REASONING_OPTIONS,
      });
      return output?.answer ?? 'other';
    } catch (error) {
      this.logger.warn(`Decision check failed: ${String(error)}`);
      return 'other';
    }
  }

  /** What Sarah says when a background job ends, from its request and final answer. */
  async jobDoneLine(
    request: string,
    answer: string,
    failed: boolean,
    fallbackTitle: string,
  ): Promise<z.infer<typeof SpokenReplySchema>> {
    const fallback = {
      spoken: failed
        ? `${fallbackTitle} didn't work out. It's in the app.`
        : `${fallbackTitle} is done. It's in the app.`,
      title: fallbackTitle.slice(0, 60),
      detail: '',
    };
    try {
      const { output } = await generateText({
        model: this.aiService.getLanguageModel(OPENROUTER_CHAT_MODEL),
        system: JOB_DONE_PROMPT,
        messages: [
          {
            role: 'user',
            content: `The request: ${JSON.stringify(request.slice(0, 2_000))}\n\n${
              failed ? 'It did not finish.' : 'It finished.'
            } The final answer:\n${answer.slice(0, 6_000) || '(none)'}`,
          },
        ],
        output: Output.object({ schema: SpokenReplySchema }),
        providerOptions: FAST_REASONING_OPTIONS,
      });
      if (!output?.spoken?.trim()) return fallback;
      return {
        spoken: output.spoken.trim(),
        title: output.title.trim() || fallback.title,
        detail: output.detail.trim(),
      };
    } catch (error) {
      this.logger.warn(`Job done line failed, using fallback: ${String(error)}`);
      return fallback;
    }
  }

  /** A short line to say for a written answer: as is when it's short, else condensed. */
  async spokenReply(
    transcript: string,
    answer: string,
    needsConfirmation: boolean,
  ): Promise<z.infer<typeof SpokenReplySchema>> {
    const fallback = fallbackSpokenReply(answer, needsConfirmation);
    if (!answer.trim()) return fallback;
    // A short plain answer can be spoken as is; skip the extra model call.
    const direct = directSpokenReply(answer, needsConfirmation);
    if (direct) return direct;
    try {
      const { output } = await generateText({
        model: this.aiService.getLanguageModel(OPENROUTER_CHAT_MODEL),
        system: SPOKEN_REPLY_PROMPT,
        messages: [
          {
            role: 'user',
            content: `The user said: ${JSON.stringify(transcript)}\n\nThe assistant answered:\n${answer.slice(0, 6_000)}${
              needsConfirmation
                ? '\n\n(The action is prepared and waits for the user to confirm.)'
                : ''
            }`,
          },
        ],
        output: Output.object({ schema: SpokenReplySchema }),
        providerOptions: FAST_REASONING_OPTIONS,
      });
      if (!output?.spoken?.trim()) return fallback;
      return {
        spoken: output.spoken.trim(),
        title: output.title.trim() || fallback.title,
        detail: output.detail.trim(),
      };
    } catch (error) {
      this.logger.warn(`Spoken reply failed, using fallback: ${String(error)}`);
      return fallback;
    }
  }
}
