/**
 * Replays production chat turns against the real model.
 *
 *   OPENROUTER_API_KEY=… pnpm evals:replay [--only <id,id>] [--repeat <n>] [--out <file.json>]
 *                                           [--routing intent|core]
 *
 * --routing runs the turns in that CHAT_ROUTING_MODE, whatever the environment says.
 *
 * A case passes when every repeat passes. Cases marked `knownFailure` for the
 * routing mode of the run don't fail it; they are listed, and shown as `passes?` when every repeat
 * passed. Some fail only now and then, so rerun with --repeat 3 before
 * removing the mark.
 */
import './replay-env';
import { writeFileSync } from 'node:fs';
import { chatRoutingMode } from '../../chat-routing-mode';
import { REPLAY_CASES } from './replay-cases';
import { runReplayCase } from './replay-harness';
import { checkOutcome } from './replay-checks';
import type { ReplayCase, ReplayOutcome, ReplayResult } from './replay.types';
import { knownFailureIn } from './replay-checks';

const CONCURRENCY = 4;

async function runCase(replayCase: ReplayCase): Promise<ReplayResult> {
  let outcome: ReplayOutcome;
  try {
    outcome = await runReplayCase(replayCase);
  } catch (error) {
    outcome = {
      response: '',
      reasoning: '',
      toolCalls: [],
      toolArgs: [],
      resultTypes: [],
      cardTypes: [],
      steps: [],
      modelCalls: 0,
      modelCallKinds: [],
      logs: [],
      modelInput: '',
      timeline: [],
      durationMs: 0,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
  }
  const checks = checkOutcome(replayCase.expect, outcome);
  return { replayCase, outcome, checks, passed: checks.every((check) => check.passed) };
}

async function runAll(cases: ReplayCase[], repeat: number): Promise<ReplayResult[][]> {
  const jobs = cases.flatMap((replayCase, caseIndex) =>
    Array.from({ length: repeat }, () => ({ replayCase, caseIndex })),
  );
  const results: ReplayResult[][] = cases.map(() => []);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      results[job.caseIndex].push(await runCase(job.replayCase));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
  return results;
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  if (!process.env.OPENROUTER_API_KEY) {
    console.error('OPENROUTER_API_KEY is not set: replay evals call the real model.');
    process.exitCode = 1;
    return;
  }
  const routing = argValue('--routing');
  if (routing) process.env.CHAT_ROUTING_MODE = routing;
  const only = argValue('--only')?.split(',');
  const repeat = Math.max(1, Number(argValue('--repeat') ?? '1'));
  const cases = only ? REPLAY_CASES.filter((item) => only.includes(item.id)) : REPLAY_CASES;

  const results = await runAll(cases, repeat);

  let unexpectedFailures = 0;
  let nowPassing = 0;
  const lines: string[] = [];
  results.forEach((runs, index) => {
    const replayCase = cases[index];
    const passes = runs.filter((run) => run.passed).length;
    const passed = passes === runs.length;
    const known = Boolean(knownFailureIn(replayCase, chatRoutingMode()));
    const status = passed ? (known ? 'passes?' : 'pass') : known ? 'known' : 'FAIL';
    if (!passed && !known) unexpectedFailures += 1;
    if (passed && known) nowPassing += 1;
    lines.push(
      `${status.padEnd(7)} ${passes}/${runs.length}  ${replayCase.id.padEnd(28)} ${replayCase.name}`,
    );
    if (passed) return;
    const failed = runs.find((run) => !run.passed);
    if (!failed) return;
    for (const check of failed.checks.filter((item) => !item.passed)) {
      lines.push(`            ✗ ${check.label}: ${check.detail ?? ''}`.slice(0, 400));
    }
    lines.push(`            tools: ${failed.outcome.toolCalls.join(', ') || 'none'}`);
    lines.push(`            model calls: ${failed.outcome.modelCallKinds.join(' | ')}`);
    for (const log of failed.outcome.logs.slice(0, 3)) lines.push(`            ${log}`);
    lines.push(
      `            route: ${(failed.outcome.routing ?? '').split(', eligibleToolCount')[0]}`,
    );
    lines.push(`            reply: ${failed.outcome.response.replace(/\s+/g, ' ').slice(0, 220)}`);
  });

  const total = cases.length;
  const passedCount = results.filter((runs) => runs.every((run) => run.passed)).length;
  console.log(`routing mode: ${chatRoutingMode()}`);
  console.log(lines.join('\n'));
  console.log(
    `\n${passedCount}/${total} cases pass` +
      ` (${unexpectedFailures} unexpected failures, ${nowPassing} known failures now passing)`,
  );

  const out = argValue('--out');
  if (out) {
    writeFileSync(
      out,
      JSON.stringify(
        results.map((runs, index) => ({
          id: cases[index].id,
          runs: runs.map((run) => ({
            passed: run.passed,
            checks: run.checks,
            outcome: run.outcome,
          })),
        })),
        null,
        2,
      ),
    );
  }
  process.exitCode = unexpectedFailures > 0 ? 1 : 0;
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
