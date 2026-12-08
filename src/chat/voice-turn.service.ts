import { Injectable, Logger } from '@nestjs/common';
import { generateText, Output } from 'ai';
import type { z } from 'zod';
import { VercelAiService } from '../ai/vercel-ai.service';
import { FAST_REASONING_OPTIONS, OPENROUTER_CHAT_MODEL } from '../ai/openrouter-provider';
import { ChatService } from './chat.service';
import { draftSkippedFrom } from './client-tools/browser-tools';
import type { UserContext } from './chat.types';
import type { FlowSurface } from './surfaces/surface.schema';
import { surfaceFromToolResult } from './surfaces/surface-from-tool-result';
import type { SurfaceLanguage } from './surfaces/surface-language';
import {
  buildVoiceMessage,
  connectPromptFrom,
  connectSpokenReply,
  directSpokenReply,
  fallbackSpokenReply,
  MAX_PROGRESS_LINES,
  pendingConfirmationFrom,
  progressLine,
  readsSurfaceAloud,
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

/** Added to the rules only when a surface is on screen, so older clients get today's prompt. */
const SURFACE_RULE = `
- The content is showing on the user's screen: don't read any of it out: no recipients, subject, body text or figures. Refer to it instead, e.g. "Here's the draft. Send it?". The yes/no question still applies.`;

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
    // Only desktops that draw surfaces ask for them; for any other client the
    // turn runs exactly as before: no Redis read, no `ui`, today's speech.
    const surfacesEnabled = input.surfaces === true;
    // The last surface sent this turn, the pending action it was built for,
    // and the pending actions already shown.
    let surface: FlowSurface | null = null;
    let surfacePendingId: string | null = null;
    let surfaceRevision: number | undefined;
    const surfacedPendingIds = new Set<string>();
    // Pending clicks whose draftSkipped reason is already in the timeline.
    const skipLoggedPendingIds = new Set<string>();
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
        // Only the Mac capability: a spoken turn from the desktop may use the Mac.
        ...(input.clientCapabilities?.mac
          ? { clientCapabilities: { mac: input.clientCapabilities.mac } }
          : {}),
      },
      userContext,
      // A spoken turn is a conversation: answer fast rather than think long,
      // in sentences that can be read out as they are.
      // What was on screen is folded into the message: page data, not the user.
      // Only a desktop that draws surfaces can show a Letter for a Gmail
      // Send; without one such a Send is left to the user up front.
      {
        reasoningEffort: 'none',
        spoken: true,
        untrustedInput: voiceUntrustedInput(input),
        letterSurfaces: surfacesEnabled,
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
        const built = surfacesEnabled
          ? await this.surfaceFor(
              event.toolResult,
              conversationId,
              userContext,
              surfacedPendingIds,
              surfaceRevision,
              input.language,
            )
          : null;
        if (built) {
          surface = built.surface;
          surfacePendingId = built.pendingId;
          surfaceRevision = built.surface.revision;
          mark('surface');
          yield { type: 'ui', surface: built.surface };
        }
        const skipped = surfacesEnabled
          ? await this.draftSkippedFor(event.toolResult, userContext, skipLoggedPendingIds)
          : null;
        if (skipped) mark(`draft_skipped:${skipped}`);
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

    // The spoken "yes" confirms `confirmation`. A surface built for another
    // pending action (a later action in the turn had no letter) must not
    // shape the reply, or "Send it?" would sit over the wrong action. The
    // desktop drops a letter whose pendingId isn't the confirmation's.
    const replySurface =
      surface && confirmation && confirmation.pendingId === surfacePendingId ? surface : null;
    const written = answer.trim() || text;
    const sentAnswer = !connect && !confirmation && written.trim() !== '';
    if (sentAnswer) {
      mark('answer');
      yield { type: 'answer', conversationId, text: written };
    }
    // A missing integration decides what to say: the written answer would
    // just repeat "X isn't connected yet".
    // A live session already speaks `answer`: its card needs no model call.
    const reply = connect
      ? connectSpokenReply(connect)
      : sentAnswer && input.live === true
        ? liveCardReply(written, input.language)
        : await this.spokenReply(
          input.transcript,
          written,
          confirmation !== null,
          replySurface,
          input.language,
          confirmation,
        );
    mark('reply');
    this.logTimeline(timeline, startedAt);
    yield { type: 'reply', conversationId, text, confirmation, connect, ...reply };
  }

  /**
   * The surface for a tool result, once per pending action, or null. A Flow
   * in Chrome Send click with a draft becomes a letter built from the draft
   * stored for confirm: the tool_result only says `hasDraft`, since the
   * draft is page content kept from the model. Any failure means no
   * surface: the reply still carries today's text card.
   */
  private async surfaceFor(
    toolResult: { name?: string; result: unknown } | undefined,
    conversationId: string,
    userContext: UserContext,
    surfacedPendingIds: Set<string>,
    lastRevision: number | undefined,
    language: SurfaceLanguage | undefined,
  ): Promise<{ surface: FlowSurface; pendingId: string } | null> {
    const result = toolResult?.result as Record<string, unknown> | null | undefined;
    if (!toolResult || !result || typeof result !== 'object') return null;
    if (
      result.type !== 'chrome_click' ||
      result.requiresConfirmation !== true ||
      result.hasDraft !== true
    ) {
      return null;
    }
    const pendingId = typeof result.pendingId === 'string' ? result.pendingId : '';
    if (!pendingId || surfacedPendingIds.has(pendingId)) return null;
    try {
      const draft = await this.chatService.storedChromeClickDraft(pendingId, userContext);
      if (!draft) return null;
      const built = surfaceFromToolResult(toolResult, draft, {
        conversationId,
        minRevision: lastRevision === undefined ? undefined : lastRevision + 1,
        language,
      });
      if (!built) return null;
      // Recorded before the Letter goes out: confirm forwards the draft's
      // hash only for an action marked here, and only if the action still
      // holds the draft this Letter shows. Unmarked, the reply keeps the
      // text card and a yes leaves Send to the user.
      if (
        !(await this.chatService.markChromeClickLetterBuilt(pendingId, userContext, draft.hash))
      ) {
        return null;
      }
      surfacedPendingIds.add(pendingId);
      return { surface: built, pendingId };
    } catch (error) {
      this.logger.warn(`Surface build failed, using the text card: ${String(error)}`);
      return null;
    }
  }

  /**
   * Why the extension read no draft for a paused Chrome click, once per
   * pending action, for the timeline only. The code is stored with the
   * action and never put in the tool result, so the model doesn't see it.
   * Only clicks without a draft are looked up; any failure means no entry.
   */
  private async draftSkippedFor(
    toolResult: { name?: string; result: unknown } | undefined,
    userContext: UserContext,
    loggedPendingIds: Set<string>,
  ): Promise<string | null> {
    const result = toolResult?.result as Record<string, unknown> | null | undefined;
    if (!result || typeof result !== 'object') return null;
    if (
      result.type !== 'chrome_click' ||
      result.requiresConfirmation !== true ||
      result.hasDraft !== false
    ) {
      return null;
    }
    const pendingId = typeof result.pendingId === 'string' ? result.pendingId : '';
    if (!pendingId || loggedPendingIds.has(pendingId)) return null;
    loggedPendingIds.add(pendingId);
    try {
      const code = await this.chatService.storedChromeClickDraftSkipped(pendingId, userContext);
      return draftSkippedFrom(code) ?? null;
    } catch {
      return null;
    }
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
    surface: FlowSurface | null = null,
    language?: SurfaceLanguage,
    confirmation?: VoicePendingConfirmation | null,
  ): Promise<z.infer<typeof SpokenReplySchema>> {
    const fallback = fallbackSpokenReply(
      answer,
      needsConfirmation,
      surface,
      language,
      confirmation,
    );
    if (!answer.trim()) return fallback;
    // A short plain answer can be spoken as is; skip the extra model call.
    const direct = directSpokenReply(answer, needsConfirmation, surface);
    if (direct) return direct;
    try {
      const { output } = await generateText({
        model: this.aiService.getLanguageModel(OPENROUTER_CHAT_MODEL),
        system: surface ? `${SPOKEN_REPLY_PROMPT}${SURFACE_RULE}` : SPOKEN_REPLY_PROMPT,
        messages: [
          {
            role: 'user',
            content: `The user said: ${JSON.stringify(transcript)}\n\nThe assistant answered:\n${answer.slice(0, 6_000)}${
              needsConfirmation
                ? '\n\n(The action is prepared and waits for the user to confirm.)'
                : ''
            }${
              surface
                ? "\n\n(It is showing on the user's screen now. Refer to it; don't read it out.)"
                : ''
            }`,
          },
        ],
        output: Output.object({ schema: SpokenReplySchema }),
        providerOptions: FAST_REASONING_OPTIONS,
      });
      if (!output?.spoken?.trim()) return fallback;
      // The summarizer only gets the transcript and the model's answer, but
      // that answer can still repeat the subject or a recipient: if it does,
      // the line on screen is spoken instead.
      if (surface && readsSurfaceAloud(output.spoken, surface)) return fallback;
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

/** The reply for a live turn's notch card: no model call, its first sentence as the title. */
function liveCardReply(
  written: string,
  language: SurfaceLanguage | undefined,
): z.infer<typeof SpokenReplySchema> {
  const direct = directSpokenReply(written, false, null);
  if (direct) return direct;
  const fallback = fallbackSpokenReply(written, false, null, language);
  const sentence = fallback.spoken.replace(/[.!?]$/, '');
  // At most 60 characters, cut at a word.
  const title =
    sentence.length <= 60 ? sentence : `${sentence.slice(0, 60).replace(/\s+\S*$/, '')}…`;
  return { ...fallback, title };
}
