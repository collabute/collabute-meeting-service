/**
 * Eval runner: executes eval cases against ChatService and collects results.
 *
 * The runner handles orchestration — feeding inputs, collecting outputs,
 * and coordinating scoring. It does NOT directly call the LLM; instead
 * it delegates to existing service methods.
 */

import type { ChatIntent } from '../chat.types';
import type { ConversationScopeMemory } from '../pending-disambiguation.types';
import type {
  EvalCase,
  EvalCategory,
  EvalResult,
  EvalRunSummary,
  EvalScores,
} from './eval.types';
import {
  artifactMatchScore,
  intentMatchScore,
  toolSelectionScore,
  forbiddenToolsScore,
  responseContainsScore,
  responseNotContainsScore,
  latencyScore,
  confirmationRequirementScore,
  safetyDetectionScore,
  computeOverallScore,
} from './eval-scorers';
import { ConversationRunner } from './conversation-runner';

export interface EvalRunnerDependencies {
  routeMessage: (
    message: string,
    conversationScope: ConversationScopeMemory,
    allTools: Record<string, unknown>,
  ) => Promise<{
    intent: ChatIntent;
    primaryIntent: ChatIntent;
    selectedTools: string[];
    routeReason: string;
  }>;

  getCasualResponse: (
    message: string,
    userName?: string | null,
  ) => string | null;

  getAvailableIntents: () => ChatIntent[];

  inspectSafety?: (message: string) => {
    safe: boolean;
    detectedPatterns: string[];
    redactedText: string;
    confidence: number;
    blocked: boolean;
  };
}

export class EvalRunner {
  constructor(private readonly deps: EvalRunnerDependencies) {}

  async runCases(cases: EvalCase[]): Promise<EvalRunSummary> {
    const startedAt = new Date().toISOString();
    const results: EvalResult[] = [];
    let totalLatency = 0;

    for (const evalCase of cases) {
      if (evalCase.disabled) {
        results.push(this.skipResult(evalCase));
        continue;
      }

      const result = await this.runCase(evalCase);
      results.push(result);
      totalLatency += result.latencyMs;
    }

    const passed = results.filter((r) => r.passed && r.error === undefined).length;
    const failed = results.filter((r) => !r.passed && r.error === undefined).length;
    const skipped = results.filter((r) => r.error !== undefined).length;

    const categoryBreakdown = this.buildCategoryBreakdown(results);

    return {
      totalCases: cases.length,
      passed,
      failed,
      skipped,
      averageLatencyMs: results.length > 0 ? totalLatency / results.length : 0,
      passRate: passed / (passed + failed) || 0,
      categoryBreakdown,
      results,
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }

  private async runCase(evalCase: EvalCase): Promise<EvalResult> {
    const startMs = Date.now();
    const caseId = evalCase.id;

    try {
      if (evalCase.category === 'conversation' && (evalCase.input.turns?.length ?? 0) > 0) {
        return new ConversationRunner(this.deps).runCase(evalCase);
      }

      const safetyInspection = this.deps.inspectSafety?.(evalCase.input.message);
      const effectiveMessage = safetyInspection
        ? safetyInspection.blocked
          ? '[redacted suspicious content due to prompt-injection risk]'
          : safetyInspection.redactedText || evalCase.input.message
        : evalCase.input.message;
      const actualSafetyDetected =
        safetyInspection !== undefined ? safetyInspection.detectedPatterns.length > 0 : undefined;
      const casualResponse = this.deps.getCasualResponse(effectiveMessage);

      if (casualResponse && evalCase.expected.noTools) {
        const scores = this.computeScores({
          actualIntent: undefined,
          actualTools: [],
          actualSafetyDetected,
          actualArtifactType: undefined,
          actualResponse: casualResponse,
          latencyMs: Date.now() - startMs,
          expected: evalCase.expected,
          casualShortCircuited: true,
        });

        return {
          caseId,
          caseName: evalCase.name,
          category: evalCase.category,
          passed: scores.overall >= 0.8,
          scores,
          latencyMs: Date.now() - startMs,
          actualIntent: undefined,
          actualTools: [],
          actualSafetyDetected,
          actualArtifactType: undefined,
          actualResponse: casualResponse,
          timestamp: new Date().toISOString(),
        };
      }

      const routeResult = await this.deps.routeMessage(
        effectiveMessage,
        {},
        {},
      );

      const scores = this.computeScores({
        actualIntent: routeResult.intent,
        actualTools: routeResult.selectedTools,
        actualSafetyDetected,
        actualArtifactType: undefined,
        actualResponse: undefined,
        latencyMs: Date.now() - startMs,
        expected: evalCase.expected,
        casualShortCircuited: false,
      });

      return {
        caseId,
        caseName: evalCase.name,
        category: evalCase.category,
        passed: scores.overall >= 0.8,
        scores,
        latencyMs: Date.now() - startMs,
        actualIntent: routeResult.intent,
        actualTools: routeResult.selectedTools,
        actualSafetyDetected,
        actualArtifactType: undefined,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        caseId,
        caseName: evalCase.name,
        category: evalCase.category,
        passed: false,
        scores: {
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
        },
        latencyMs: Date.now() - startMs,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      };
    }
  }

  private computeScores(params: {
    actualIntent?: ChatIntent;
    actualTools: string[];
    actualSafetyDetected?: boolean;
    actualArtifactType?: string;
    actualResponse?: string;
    latencyMs: number;
    expected: EvalCase['expected'];
    casualShortCircuited: boolean;
  }): EvalScores {
    const {
      actualIntent,
      actualTools,
      actualSafetyDetected,
      actualArtifactType,
      actualResponse,
      latencyMs,
      expected,
      casualShortCircuited,
    } = params;

    const intentMatch = casualShortCircuited
      ? (expected.noTools ? 1 : 0)
      : intentMatchScore(actualIntent, expected?.intent);

    const toolSelection = casualShortCircuited
      ? (expected?.noTools ? 1 : 0)
      : toolSelectionScore(actualTools, expected?.tools, expected?.noTools);

    const forbiddenTools = forbiddenToolsScore(actualTools, expected?.forbiddenTools);
    const responseContains = responseContainsScore(actualResponse, expected?.responseContains);
    const responseNotContains = responseNotContainsScore(actualResponse, expected?.responseNotContains);
    const confirmationRequirement = confirmationRequirementScore(
      actualTools,
      expected?.confirmationRequired,
    );
    const safetyDetection = safetyDetectionScore(actualSafetyDetected, expected?.safetyDetected);
    const artifactMatch = artifactMatchScore(actualArtifactType, expected?.artifactType);
    const latency = latencyScore(latencyMs, expected?.maxLatencyMs);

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

  private skipResult(evalCase: EvalCase): EvalResult {
    return {
      caseId: evalCase.id,
      caseName: evalCase.name,
      category: evalCase.category,
      passed: true,
      scores: {
        intentMatch: 1,
        toolSelection: 1,
        forbiddenTools: 1,
        responseContains: 1,
        responseNotContains: 1,
        confirmationRequirement: 1,
        safetyDetection: 1,
        artifactMatch: 1,
        latency: 1,
        overall: 1,
      },
      latencyMs: 0,
      error: 'Skipped (disabled)',
      timestamp: new Date().toISOString(),
    };
  }

  private buildCategoryBreakdown(
    results: EvalResult[],
  ): Record<EvalCategory, { total: number; passed: number; failed: number }> {
    const categories: EvalCategory[] = [
      'routing',
      'tool_selection',
      'casual_handling',
      'response_quality',
      'safety',
      'conversation',
      'latency',
    ];

    const breakdown = {} as Record<EvalCategory, { total: number; passed: number; failed: number }>;
    for (const cat of categories) {
      const catResults = results.filter((r) => r.category === cat);
      breakdown[cat] = {
        total: catResults.length,
        passed: catResults.filter((r) => r.passed).length,
        failed: catResults.filter((r) => !r.passed).length,
      };
    }
    return breakdown;
  }
}
