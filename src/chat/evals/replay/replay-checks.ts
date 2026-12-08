/** Scores what a replayed turn did against what the case expects. */
import type {
  ReplayCase,
  ReplayCheck,
  ReplayExpectation,
  ReplayOutcome,
  ReplayRoutingMode,
} from './replay.types';

const ARABIC_SCRIPT = /[؀-ۿ]/g;
const LATIN_SCRIPT = /[A-Za-z]/g;
const OTHER_SCRIPT = /[֐-׿Ѐ-ӿ一-鿿]/g;

/** Link targets and URLs are Latin whatever language the reply is in. */
const SHORT_REPLY_LETTERS = 60;
const LINKS = /\]\([^)]*\)|\b[a-z]+:\/\/\S+/gi;

function scriptCheck(script: NonNullable<ReplayExpectation['script']>, reply: string): ReplayCheck {
  const response = reply.replace(LINKS, '');
  const arabic = response.match(ARABIC_SCRIPT)?.length ?? 0;
  const latin = response.match(LATIN_SCRIPT)?.length ?? 0;
  const other = response.match(OTHER_SCRIPT)?.length ?? 0;
  // The expected script has to be the larger one. A short reply (a line with a
  // file link) may be mostly a quoted title, so it only needs a clear share.
  const expected = script === 'arabic' ? arabic : latin;
  const unexpected = script === 'arabic' ? latin : arabic;
  const short = arabic + latin + other < SHORT_REPLY_LETTERS;
  const passed =
    expected > other && (expected >= unexpected || (short && expected * 2 >= unexpected));
  return {
    label: `reply is in ${script} script`,
    passed,
    detail: passed ? undefined : `arabic=${arabic}, latin=${latin}, other=${other}`,
  };
}

/** Finding and loading tools is plumbing, not the turn's first real step. */
const META_TOOLS: ReadonlySet<string> = new Set(['search_tools', 'load_tools']);

export function checkOutcome(expect: ReplayExpectation, outcome: ReplayOutcome): ReplayCheck[] {
  const checks: ReplayCheck[] = [];
  const called = new Set(outcome.toolCalls);
  const add = (label: string, passed: boolean, detail?: string) =>
    checks.push({ label, passed, detail: passed ? undefined : detail });

  add('no stream error', !outcome.error, outcome.error);
  add('replied', outcome.response.trim().length > 0, 'empty reply');

  if (expect.tools) {
    const missing = expect.tools.filter((tool) => !called.has(tool));
    add(`called ${expect.tools.join(', ')}`, missing.length === 0, `missing ${missing.join(', ')}`);
  }
  if (expect.anyOfTools) {
    add(
      `called one of ${expect.anyOfTools.join(', ')}`,
      expect.anyOfTools.some((tool) => called.has(tool)),
      `called ${outcome.toolCalls.join(', ') || 'nothing'}`,
    );
  }
  if (expect.firstToolOneOf) {
    const first = outcome.toolCalls.find((tool) => !META_TOOLS.has(tool));
    add(
      `first tool is one of ${expect.firstToolOneOf.join(', ')}`,
      first !== undefined && expect.firstToolOneOf.includes(first),
      `called ${outcome.toolCalls.join(', ') || 'nothing'}`,
    );
  }
  if (expect.forbiddenTools) {
    const used = expect.forbiddenTools.filter((tool) => called.has(tool));
    add('no forbidden tool', used.length === 0, `called ${used.join(', ')}`);
  }
  if (expect.noTools) {
    add('no tools', outcome.toolCalls.length === 0, `called ${outcome.toolCalls.join(', ')}`);
  }
  if (expect.maxToolCalls !== undefined) {
    add(
      `at most ${expect.maxToolCalls} tool calls`,
      outcome.toolCalls.length <= expect.maxToolCalls,
      `${outcome.toolCalls.length}: ${outcome.toolCalls.join(', ')}`,
    );
  }
  if (expect.maxModelCalls !== undefined) {
    add(
      `at most ${expect.maxModelCalls} model calls`,
      outcome.modelCalls <= expect.maxModelCalls,
      `${outcome.modelCalls}`,
    );
  }
  if (expect.forbiddenResultTypes) {
    const shown = expect.forbiddenResultTypes.filter((type) => outcome.resultTypes.includes(type));
    add('no unprompted card', shown.length === 0, `sent ${shown.join(', ')}`);
  }
  if (expect.forbiddenCards) {
    const shown = expect.forbiddenCards.filter((type) => outcome.cardTypes.includes(type));
    add('no card shown', shown.length === 0, `showed ${shown.join(', ')}`);
  }
  for (const type of expect.requiredCards ?? []) {
    add(
      `shows a ${type} card`,
      outcome.cardTypes.includes(type),
      `cards shown: ${outcome.cardTypes.join(', ') || 'none'}`,
    );
  }
  for (const pattern of expect.modelCallsInclude ?? []) {
    add(
      `a model call matches ${pattern}`,
      outcome.modelCallKinds.some((kind) => pattern.test(kind)),
      outcome.modelCallKinds.join(' | '),
    );
  }
  for (const pattern of expect.modelCallsExclude ?? []) {
    const found = outcome.modelCallKinds.find((kind) => pattern.test(kind));
    add(`no model call matches ${pattern}`, found === undefined, `found "${found}"`);
  }
  if (expect.maxResponseChars !== undefined) {
    add(
      `reply of at most ${expect.maxResponseChars} characters`,
      outcome.response.length <= expect.maxResponseChars,
      `${outcome.response.length}`,
    );
  }
  for (const pattern of expect.responseMatches ?? []) {
    add(`reply matches ${pattern}`, pattern.test(outcome.response), 'no match');
  }
  for (const pattern of expect.responseNotMatches ?? []) {
    const match = outcome.response.match(pattern);
    add(`reply avoids ${pattern.source.slice(0, 40)}…`, !match, `found "${match?.[0]}"`);
  }
  for (const pattern of expect.modelInputMatches ?? []) {
    add(`model received ${pattern}`, pattern.test(outcome.modelInput), outcome.modelInput);
  }
  for (const pattern of expect.modelInputNotMatches ?? []) {
    const match = outcome.modelInput.match(pattern);
    add(`model input avoids ${pattern.source.slice(0, 40)}…`, !match, `found "${match?.[0]}"`);
  }
  for (const { tool, matches } of expect.toolArgsMatch ?? []) {
    const args = outcome.toolCalls
      .map((name, index) => (name === tool ? outcome.toolArgs[index] : null))
      .filter((value): value is string => value !== null);
    add(
      `${tool} arguments match ${matches}`,
      args.some((value) => matches.test(value)),
      args.join(' | ') || 'not called',
    );
  }
  for (const { tool, matches } of expect.toolArgsNotMatch ?? []) {
    const offending = outcome.toolCalls
      .map((name, index) => (name === tool ? outcome.toolArgs[index] : null))
      .find((value) => value !== null && matches.test(value));
    add(`${tool} arguments avoid ${matches.source.slice(0, 40)}…`, !offending, offending ?? '');
  }
  if (expect.script) checks.push(scriptCheck(expect.script, outcome.response));
  return checks;
}

/** Why this case is expected to fail in the given routing mode, if it is. */
export function knownFailureIn(
  replayCase: Pick<ReplayCase, 'knownFailure'>,
  mode: ReplayRoutingMode,
): string | undefined {
  const mark = replayCase.knownFailure;
  return typeof mark === 'string' ? mark : mark?.[mode];
}
