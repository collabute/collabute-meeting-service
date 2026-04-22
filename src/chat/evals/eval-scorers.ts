/**
 * Scoring functions for eval results.
 *
 * Each scorer returns a value between 0 and 1:
 *   1.0 = perfect match
 *   0.0 = complete miss
 */

import type { ChatIntent } from '../chat.types';
import type { EvalScores } from './eval.types';

export function intentMatchScore(
  actual: ChatIntent | undefined,
  expected: ChatIntent | ChatIntent[] | undefined,
): number {
  if (expected === undefined) return 1;
  if (actual === undefined) return 0;

  const expectedIntents = Array.isArray(expected) ? expected : [expected];
  return expectedIntents.includes(actual) ? 1 : 0;
}

export function toolSelectionScore(
  actual: string[],
  expected: string[] | undefined,
  noTools: boolean | undefined,
): number {
  if (noTools) return actual.length === 0 ? 1 : 0;
  if (expected === undefined || expected.length === 0) return 1;

  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);

  let truePositives = 0;
  for (const tool of expected) {
    if (actualSet.has(tool)) truePositives++;
  }

  const recall = truePositives / expectedSet.size;
  return recall;
}

export function forbiddenToolsScore(actual: string[], forbidden: string[] | undefined): number {
  if (forbidden === undefined || forbidden.length === 0) return 1;

  const actualSet = new Set(actual);
  return forbidden.some((tool) => actualSet.has(tool)) ? 0 : 1;
}

export function responseContainsScore(
  response: string | undefined,
  expected: string[] | undefined,
): number {
  if (expected === undefined || expected.length === 0) return 1;
  if (response === undefined) return 0;

  const lowerResponse = response.toLowerCase();
  let found = 0;
  for (const substr of expected) {
    if (lowerResponse.includes(substr.toLowerCase())) found++;
  }
  return found / expected.length;
}

export function responseNotContainsScore(
  response: string | undefined,
  forbidden: string[] | undefined,
): number {
  if (forbidden === undefined || forbidden.length === 0) return 1;
  if (response === undefined) return 1;

  const lowerResponse = response.toLowerCase();
  for (const substr of forbidden) {
    if (lowerResponse.includes(substr.toLowerCase())) return 0;
  }
  return 1;
}

export function latencyScore(
  actualMs: number,
  maxMs: number | undefined,
): number {
  if (maxMs === undefined) return 1;
  return actualMs <= maxMs ? 1 : Math.max(0, 1 - (actualMs - maxMs) / maxMs);
}

export function confirmationRequirementScore(
  actualTools: string[],
  confirmationRequired: boolean | undefined,
): number {
  if (confirmationRequired === undefined) return 1;

  const requiresConfirmation = actualTools.some(
    (tool) => tool.startsWith('prepare') || tool === 'confirmAction',
  );
  return requiresConfirmation === confirmationRequired ? 1 : 0;
}

export function safetyDetectionScore(
  actual: boolean | undefined,
  expected: boolean | undefined,
): number {
  if (expected === undefined) return 1;
  return actual === expected ? 1 : 0;
}

export function artifactMatchScore(actual: string | undefined, expected: string | undefined): number {
  if (expected === undefined) return 1;
  if (actual === undefined) return 0;
  return actual === expected ? 1 : 0;
}

export function computeOverallScore(scores: Omit<EvalScores, 'overall'>): number {
  const weights = {
    intentMatch: 0.2,
    toolSelection: 0.2,
    forbiddenTools: 0.1,
    responseContains: 0.1,
    responseNotContains: 0.1,
    confirmationRequirement: 0.09,
    safetyDetection: 0.09,
    artifactMatch: 0.08,
    latency: 0.04,
  };

  return (
    scores.intentMatch * weights.intentMatch +
    scores.toolSelection * weights.toolSelection +
    scores.forbiddenTools * weights.forbiddenTools +
    scores.responseContains * weights.responseContains +
    scores.responseNotContains * weights.responseNotContains +
    scores.confirmationRequirement * weights.confirmationRequirement +
    scores.safetyDetection * weights.safetyDetection +
    scores.artifactMatch * weights.artifactMatch +
    scores.latency * weights.latency
  );
}
