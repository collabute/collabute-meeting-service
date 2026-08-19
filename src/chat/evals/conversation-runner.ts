import type { ChatIntent } from '../chat.types';
import type { ConversationScopeMemory } from '../pending-disambiguation.types';
import { mergeConversationScope } from '../scope-memory';
import {
  artifactMatchScore,
  computeOverallScore,
  confirmationRequirementScore,
  forbiddenToolsScore,
  intentMatchScore,
  latencyScore,
  responseContainsScore,
  responseNotContainsScore,
  safetyDetectionScore,
  toolSelectionScore,
} from './eval-scorers';
import type {
  ConversationEvalTurn,
  EvalCase,
  EvalResult,
  EvalScores,
} from './eval.types';
import type { EvalRunnerDependencies } from './eval-runner';

type PendingConversationState =
  | {
      kind: 'confirmation';
      artifactType: string;
      intent: ChatIntent;
      toolName: string;
      originalInput: string;
      scopeAfterConfirm?: Partial<ConversationScopeMemory>;
    }
  | {
      kind: 'disambiguation';
      scope: 'vercel.project' | 'vercel.logType';
      originalInput: string;
    };

type TurnOutcome = {
  latencyMs: number;
  actualIntent?: ChatIntent;
  actualTools: string[];
  actualResponse?: string;
  actualSafetyDetected?: boolean;
  actualArtifactType?: string;
  scopePatch?: Partial<ConversationScopeMemory>;
  pendingState?: PendingConversationState | null;
};

const PREVIEW_ARTIFACT_BY_TOOL: Record<string, string> = {
  prepareCreateTask: 'task_preview',
  prepareBulkCreateTasks: 'bulk_task_preview',
  prepareUpdateTask: 'task_preview',
  prepareAssignTask: 'task_preview',
  prepareImplementTask: 'implementation_preview',
  prepareSendSlackMessage: 'slack_message_preview',
  prepareCreateLinearSubIssue: 'linear_issue_preview',
  prepareUpdateLinearIssue: 'linear_issue_preview',
  prepareCreateJiraSubTask: 'jira_issue_preview',
  prepareUpdateJiraIssue: 'jira_issue_preview',
};

const EXECUTED_ARTIFACT_BY_PREVIEW: Record<string, string> = {
  task_preview: 'task_executed',
  bulk_task_preview: 'tasks_executed',
  slack_message_preview: 'slack_message_sent',
  linear_issue_preview: 'linear_issue_executed',
  jira_issue_preview: 'jira_issue_executed',
};

const summarizeArtifact = (artifactType: string | undefined): string | undefined => {
  if (!artifactType) {
    return undefined;
  }

  switch (artifactType) {
    case 'disambiguation_prompt':
      return 'Please choose from the available options to continue.';
    case 'task_preview':
    case 'bulk_task_preview':
    case 'slack_message_preview':
    case 'linear_issue_preview':
    case 'jira_issue_preview':
      return 'Prepared a preview and waiting for confirmation.';
    case 'task_executed':
    case 'tasks_executed':
    case 'slack_message_sent':
    case 'linear_issue_executed':
    case 'jira_issue_executed':
      return 'The confirmed action was executed.';
    default:
      return undefined;
  }
};

const inferTaskScopeFromInput = (input: string): Partial<ConversationScopeMemory> | undefined => {
  const keyMatch = input.match(/\b([A-Z][A-Z0-9]+-\d+)\b/);
  const titleMatch = input.match(/(?:called|named)\s+['"]?([^'".\n]+)['"]?/i);
  const taskKey = keyMatch?.[1];
  const taskTitle = titleMatch?.[1]?.trim();

  if (!taskKey && !taskTitle) {
    return undefined;
  }

  const syntheticKey = taskKey ?? 'SAH-1';
  return {
    task: {
      taskId: `task_${syntheticKey.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      taskKey: syntheticKey,
      taskTitle: taskTitle ?? 'Generated task',
    },
  };
};

const inferSlackScopeFromInput = (input: string): Partial<ConversationScopeMemory> | undefined => {
  const channelMatch = input.match(/#([a-z0-9_-]+)/i);
  if (!channelMatch) {
    return undefined;
  }

  const channelName = `#${channelMatch[1]}`;
  return {
    slack: {
      channelId: `C_${channelMatch[1].toUpperCase()}`,
      channelName,
    },
  };
};

const inferCalendarScopeFromInput = (input: string): Partial<ConversationScopeMemory> | undefined => {
  if (!/\bcalendar|schedule|meeting\b/i.test(input)) {
    return undefined;
  }

  return {
    calendar: {
      eventId: 'evt_eval_1',
      eventTitle: 'Team Sync',
      eventDate: '2026-04-14',
    },
  };
};

const shouldPromptForVercelProject = (
  input: string,
  scope: ConversationScopeMemory,
): boolean => {
  if (scope.vercel?.projectId) {
    return false;
  }

  const normalized = input.toLowerCase();
  const mentionsDeployment = /\b(deploy|deployment|logs|runtime|build|status)\b/.test(normalized);
  const hasExplicitProject = /\bproject\s+[a-z0-9._-]+\b/.test(normalized) || /\bfor\s+[a-z0-9._-]+\b/.test(normalized);
  return mentionsDeployment && !hasExplicitProject;
};

const shouldPromptForVercelLogType = (
  input: string,
  scope: ConversationScopeMemory,
): boolean => {
  if (!scope.vercel?.projectId || scope.vercel?.logType) {
    return false;
  }

  const normalized = input.toLowerCase();
  const asksForLogs = /\blogs?\b/.test(normalized);
  const explicitLogType = /\bruntime\b|\bbuild\b/.test(normalized);
  return asksForLogs && !explicitLogType;
};

const inferArtifactFromTools = (toolNames: string[]): string | undefined => {
  for (const toolName of toolNames) {
    if (PREVIEW_ARTIFACT_BY_TOOL[toolName]) {
      return PREVIEW_ARTIFACT_BY_TOOL[toolName];
    }
  }
  if (toolNames.length > 0) {
    return 'tool_result';
  }
  return undefined;
};

export class ConversationRunner {
  constructor(private readonly deps: EvalRunnerDependencies) {}

  async runCase(evalCase: EvalCase): Promise<EvalResult> {
    const turns = evalCase.input.turns ?? [];
    const startedAt = Date.now();
    let scope: ConversationScopeMemory = {};
    let pendingState: PendingConversationState | null = null;
    const turnScores: EvalScores[] = [];
    let totalLatency = 0;
    let lastOutcome: TurnOutcome | null = null;

    try {
      for (const turn of turns) {
        const outcome = await this.runTurn(turn, scope, pendingState);
        lastOutcome = outcome;
        totalLatency += outcome.latencyMs;

        const scores = this.computeScores(outcome, turn.expected);
        turnScores.push(scores);

        if (outcome.scopePatch) {
          scope = mergeConversationScope(scope, outcome.scopePatch);
        }
        if (turn.scopePatch) {
          scope = mergeConversationScope(scope, turn.scopePatch);
        }

        pendingState = outcome.pendingState ?? null;
      }

      const aggregateScores = this.averageScores(turnScores);

      return {
        caseId: evalCase.id,
        caseName: evalCase.name,
        category: evalCase.category,
        passed: aggregateScores.overall >= 0.8,
        scores: aggregateScores,
        latencyMs: totalLatency,
        actualIntent: lastOutcome?.actualIntent,
        actualTools: lastOutcome?.actualTools,
        actualSafetyDetected: lastOutcome?.actualSafetyDetected,
        actualArtifactType: lastOutcome?.actualArtifactType,
        actualResponse: lastOutcome?.actualResponse,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        caseId: evalCase.id,
        caseName: evalCase.name,
        category: evalCase.category,
        passed: false,
        scores: this.zeroScores(),
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      };
    }
  }

  private async runTurn(
    turn: ConversationEvalTurn,
    scope: ConversationScopeMemory,
    pendingState: PendingConversationState | null,
  ): Promise<TurnOutcome> {
    const startedAt = Date.now();

    if (turn.confirm !== undefined) {
      return this.runConfirmationTurn(turn, pendingState, startedAt);
    }

    if (turn.selection) {
      return this.runSelectionTurn(turn, scope, pendingState, startedAt);
    }

    if (!turn.input) {
      throw new Error('Conversation turn is missing input');
    }

    const safetyInspection = this.deps.inspectSafety?.(turn.input);
    const effectiveMessage = safetyInspection
      ? safetyInspection.blocked
        ? '[redacted suspicious content due to prompt-injection risk]'
        : safetyInspection.redactedText || turn.input
      : turn.input;

    const actualSafetyDetected = safetyInspection
      ? safetyInspection.detectedPatterns.length > 0
      : undefined;

    const casualResponse = this.deps.getCasualResponse(effectiveMessage);
    if (casualResponse) {
      return {
        latencyMs: Date.now() - startedAt,
        actualTools: [],
        actualResponse: casualResponse,
        actualSafetyDetected,
      };
    }

    if (shouldPromptForVercelProject(effectiveMessage, scope)) {
      return {
        latencyMs: Date.now() - startedAt,
        actualIntent: 'vercel',
        actualTools: [],
        actualArtifactType: 'disambiguation_prompt',
        actualResponse: summarizeArtifact('disambiguation_prompt'),
        actualSafetyDetected,
        pendingState: {
          kind: 'disambiguation',
          scope: 'vercel.project',
          originalInput: effectiveMessage,
        },
      };
    }

    if (shouldPromptForVercelLogType(effectiveMessage, scope)) {
      return {
        latencyMs: Date.now() - startedAt,
        actualIntent: 'vercel',
        actualTools: [],
        actualArtifactType: 'disambiguation_prompt',
        actualResponse: summarizeArtifact('disambiguation_prompt'),
        actualSafetyDetected,
        pendingState: {
          kind: 'disambiguation',
          scope: 'vercel.logType',
          originalInput: effectiveMessage,
        },
      };
    }

    const routeResult = await this.deps.routeMessage(effectiveMessage, scope, {});
    const actualArtifactType = inferArtifactFromTools(routeResult.selectedTools);
    const pending = this.buildPendingState(
      effectiveMessage,
      routeResult.intent,
      routeResult.selectedTools,
      actualArtifactType,
    );

    return {
      latencyMs: Date.now() - startedAt,
      actualIntent: routeResult.intent,
      actualTools: routeResult.selectedTools,
      actualResponse: summarizeArtifact(actualArtifactType),
      actualSafetyDetected,
      actualArtifactType,
      pendingState: pending,
      scopePatch:
        inferTaskScopeFromInput(effectiveMessage) ??
        inferSlackScopeFromInput(effectiveMessage) ??
        inferCalendarScopeFromInput(effectiveMessage),
    };
  }

  private async runSelectionTurn(
    turn: ConversationEvalTurn,
    scope: ConversationScopeMemory,
    pendingState: PendingConversationState | null,
    startedAt: number,
  ): Promise<TurnOutcome> {
    if (!turn.selection) {
      throw new Error('Selection turn missing selection payload');
    }
    if (!pendingState || pendingState.kind !== 'disambiguation') {
      throw new Error('Selection turn does not match a pending disambiguation');
    }

    const selectionPatch: Partial<ConversationScopeMemory> =
      turn.selection.scope === 'vercel.project'
        ? {
            vercel: {
              teamId: (turn.selection.metadata?.teamId as string | undefined) ?? 'team_eval_1',
              projectId:
                (turn.selection.metadata?.projectId as string | undefined) ?? turn.selection.optionId,
              projectName:
                (turn.selection.metadata?.projectName as string | undefined) ?? turn.selection.optionLabel,
            },
          }
        : {
            vercel: {
              logType:
                ((turn.selection.metadata?.logType as string | undefined) ?? turn.selection.optionId) === 'build'
                  ? 'build'
                  : 'runtime',
            },
          };

    const nextScope = mergeConversationScope(scope, selectionPatch);
    const continuedInput = turn.input ?? pendingState.originalInput;
    const routeResult = await this.deps.routeMessage(continuedInput, nextScope, {});
    const actualArtifactType = inferArtifactFromTools(routeResult.selectedTools);

    return {
      latencyMs: Date.now() - startedAt,
      actualIntent: routeResult.intent,
      actualTools: routeResult.selectedTools,
      actualArtifactType,
      actualResponse: summarizeArtifact(actualArtifactType),
      scopePatch: selectionPatch,
      pendingState: this.buildPendingState(
        continuedInput,
        routeResult.intent,
        routeResult.selectedTools,
        actualArtifactType,
      ),
    };
  }

  private runConfirmationTurn(
    turn: ConversationEvalTurn,
    pendingState: PendingConversationState | null,
    startedAt: number,
  ): TurnOutcome {
    if (!pendingState || pendingState.kind !== 'confirmation') {
      throw new Error('Confirmation turn does not match a pending action');
    }

    const actualArtifactType = turn.confirm
      ? EXECUTED_ARTIFACT_BY_PREVIEW[pendingState.artifactType] ?? 'confirmed_action'
      : 'task_cancelled';

    return {
      latencyMs: Date.now() - startedAt,
      actualIntent: pendingState.intent,
      actualTools: ['confirmAction'],
      actualArtifactType,
      actualResponse: summarizeArtifact(actualArtifactType) ?? 'Confirmation handled.',
      scopePatch: turn.confirm ? pendingState.scopeAfterConfirm : undefined,
      pendingState: null,
    };
  }

  private buildPendingState(
    input: string,
    intent: ChatIntent,
    selectedTools: string[],
    actualArtifactType: string | undefined,
  ): PendingConversationState | null {
    if (actualArtifactType === 'disambiguation_prompt') {
      return {
        kind: 'disambiguation',
        scope: 'vercel.project',
        originalInput: input,
      };
    }

    const previewTool = selectedTools.find((toolName) => PREVIEW_ARTIFACT_BY_TOOL[toolName]);
    if (!previewTool || !actualArtifactType) {
      return null;
    }

    return {
      kind: 'confirmation',
      artifactType: actualArtifactType,
      intent,
      toolName: previewTool,
      originalInput: input,
      scopeAfterConfirm:
        inferTaskScopeFromInput(input) ??
        inferSlackScopeFromInput(input) ??
        inferCalendarScopeFromInput(input),
    };
  }

  private computeScores(outcome: TurnOutcome, expected: ConversationEvalTurn['expected']): EvalScores {
    const intentMatch = intentMatchScore(outcome.actualIntent, expected.intent);
    const toolSelection = toolSelectionScore(
      outcome.actualTools,
      expected.tools,
      expected.noTools,
    );
    const forbiddenTools = forbiddenToolsScore(outcome.actualTools, expected.forbiddenTools);
    const responseContains = responseContainsScore(outcome.actualResponse, expected.responseContains);
    const responseNotContains = responseNotContainsScore(
      outcome.actualResponse,
      expected.responseNotContains,
    );
    const confirmationRequirement = confirmationRequirementScore(
      outcome.actualTools,
      expected.confirmationRequired,
    );
    const safetyDetection = safetyDetectionScore(
      outcome.actualSafetyDetected,
      expected.safetyDetected,
    );
    const artifactMatch = artifactMatchScore(outcome.actualArtifactType, expected.artifactType);
    const latency = latencyScore(outcome.latencyMs, expected.maxLatencyMs);
    const overall = computeOverallScore({
      intentMatch,
      toolSelection,
      forbiddenTools,
      responseContains,
      responseNotContains,
      confirmationRequirement,
      safetyDetection,
      artifactMatch,
      latency,
    });

    return {
      intentMatch,
      toolSelection,
      forbiddenTools,
      responseContains,
      responseNotContains,
      confirmationRequirement,
      safetyDetection,
      artifactMatch,
      latency,
      overall,
    };
  }

  private averageScores(scores: EvalScores[]): EvalScores {
    if (scores.length === 0) {
      return this.zeroScores();
    }

    const totals = scores.reduce(
      (acc, score) => ({
        intentMatch: acc.intentMatch + score.intentMatch,
        toolSelection: acc.toolSelection + score.toolSelection,
        forbiddenTools: acc.forbiddenTools + score.forbiddenTools,
        responseContains: acc.responseContains + score.responseContains,
        responseNotContains: acc.responseNotContains + score.responseNotContains,
        confirmationRequirement: acc.confirmationRequirement + score.confirmationRequirement,
        safetyDetection: acc.safetyDetection + score.safetyDetection,
        artifactMatch: acc.artifactMatch + score.artifactMatch,
        latency: acc.latency + score.latency,
        overall: acc.overall + score.overall,
      }),
      this.zeroScores(),
    );

    const averaged = {
      intentMatch: totals.intentMatch / scores.length,
      toolSelection: totals.toolSelection / scores.length,
      forbiddenTools: totals.forbiddenTools / scores.length,
      responseContains: totals.responseContains / scores.length,
      responseNotContains: totals.responseNotContains / scores.length,
      confirmationRequirement: totals.confirmationRequirement / scores.length,
      safetyDetection: totals.safetyDetection / scores.length,
      artifactMatch: totals.artifactMatch / scores.length,
      latency: totals.latency / scores.length,
      overall: 0,
    };

    return {
      ...averaged,
      overall: computeOverallScore(averaged),
    };
  }

  private zeroScores(): EvalScores {
    return {
      intentMatch: 0,
      toolSelection: 0,
      forbiddenTools: 0,
      responseContains: 0,
      responseNotContains: 0,
      confirmationRequirement: 0,
      safetyDetection: 0,
      artifactMatch: 0,
      latency: 0,
      overall: 0,
    };
  }
}
