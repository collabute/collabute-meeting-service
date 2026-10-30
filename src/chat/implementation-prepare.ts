const TITLE_MAX = 200;

export function implementationWorkTitle(input: {
  title?: unknown;
  prompt?: unknown;
}): string | null {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title) return title.slice(0, TITLE_MAX);

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt) return null;

  const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine ? firstLine.slice(0, TITLE_MAX) : null;
}

export const PREPARE_IMPLEMENT_TASK_DESCRIPTION =
  'If the user wants code changed or a PR opened (fix, add, implement, refactor, typecheck, ship), call this. Never write a setup-blocked card. Never ask them to create a ticket first. Pass taskIdentifier only when they named a key or the thread is already on a task. title and prompt describe the work when creating a task. Never invent a GitHub repository; only pass repo if the user named owner/name. Returns a confirmation strip only — do not call confirmAction.';
