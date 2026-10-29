import {
  FLOW_MEMORY_TOOL_NAMES,
  FLOW_MEMORY_WRITE_TOOL_NAMES,
} from '../common/clients/mcp-memory-tools';

/**
 * memory_write and memory_delete run without prepare + confirm, so a turn
 * that read outside content (a transcript, an email, a Linear issue, a web
 * page) could be steered by that content into saving or wiping what Flow
 * remembers about the user. This guard keeps those writes to turns driven by
 * the user alone:
 *
 * - Once a turn has seen outside content it is tainted, and memory writes and
 *   deletes don't run. The model gets a result telling it to ask the user,
 *   who confirms in their next message: a turn whose only input is that
 *   message is clean, so the write then goes through.
 * - One delete per turn: a second one asks the user first.
 * - Unattended runs (background jobs, scheduled routines) never change memories.
 */

/**
 * Tools whose output is not outside content: the user's own memories and the
 * search_tools/load_tools meta tools. Every other tool result is treated as
 * untrusted (ChatService runs each one through sanitizeUnknownForPrompt as
 * `tool_result:<name>`), so it taints the turn. Unknown and future tools
 * (new connector providers) taint by default.
 */
const NON_TAINTING_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...FLOW_MEMORY_TOOL_NAMES,
  'search_tools',
  'load_tools',
]);

export function toolOutputTaintsTurn(toolName: string): boolean {
  return !NON_TAINTING_TOOL_NAMES.has(toolName);
}

/** The memory names the turn's memory index listed. */
export interface MemoryIndexNames {
  names: readonly string[];
  /** False when the index left some memories out (truncated). */
  complete: boolean;
}

export interface MemoryWriteGuardOptions {
  /**
   * What outside content the turn's input carried besides the user's own
   * message (documents, attached files, pasted text). Null when none.
   */
  taintedBy?: string | null;
  /** Nobody is watching the run: memories are never changed. */
  unattended?: boolean;
  /** Names from the turn's memory index, to tell a new memory from an overwrite. */
  memoryIndex?: MemoryIndexNames | null;
  /** Every memory name, for when the index is incomplete. Null when unavailable. */
  listMemoryNames?: () => Promise<readonly string[] | null>;
}

export type MemoryWriteRefusalReason =
  | 'untrusted_content'
  | 'overwrite'
  | 'second_delete'
  | 'unattended';

export interface MemoryWriteRefusal {
  type: 'memory_change_needs_user';
  toolName: string;
  reason: MemoryWriteRefusalReason;
  saved: false;
  needsUserConfirmation: boolean;
  message: string;
}

/** The kebab-case name memory.write gives a memory: its own, or one from the title. */
export function memoryWriteTargetName(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const record = args as Record<string, unknown>;
  const explicit = typeof record.name === 'string' ? record.name.trim() : '';
  if (explicit) return explicit;
  const title = typeof record.title === 'string' ? record.title : '';
  const derived = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return derived || null;
}

function memoryDeleteTargetName(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const name = (args as Record<string, unknown>).name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/** One per turn: ChatService.buildTools makes a new one for every run. */
export class MemoryWriteGuard {
  private taintSource: string | null;
  private deletesThisTurn = 0;

  constructor(private readonly options: MemoryWriteGuardOptions = {}) {
    this.taintSource = options.taintedBy ?? null;
  }

  /** What first tainted the turn, or null while it is clean. */
  get taintedBy(): string | null {
    return this.taintSource;
  }

  /** Records that a tool's output reached the model this turn. */
  noteToolOutput(toolName: string): void {
    if (this.taintSource || !toolOutputTaintsTurn(toolName)) return;
    this.taintSource = toolName;
  }

  /**
   * Null when the call may run; otherwise the result to give the model
   * instead of running it.
   */
  async check(toolName: string, args: unknown): Promise<MemoryWriteRefusal | null> {
    if (!FLOW_MEMORY_WRITE_TOOL_NAMES.has(toolName)) return null;

    if (this.options.unattended) {
      return this.refusal(
        toolName,
        'unattended',
        false,
        'Memories are not changed in a background run. Mention in your result what you would remember or forget, so the user can ask for it in chat.',
      );
    }

    if (toolName === 'memory_delete') {
      const name = memoryDeleteTargetName(args);
      const target = name ? `"${name}"` : 'this memory';
      if (this.taintSource) {
        return this.refusal(
          toolName,
          'untrusted_content',
          true,
          `${target} was not deleted: this turn read outside content (${this.taintSource}), so memories can't be deleted without the user. Ask the user in plain language whether to forget ${target}, and delete it only after they confirm in their next message.`,
        );
      }
      if (this.deletesThisTurn >= 1) {
        return this.refusal(
          toolName,
          'second_delete',
          true,
          `${target} was not deleted: only one memory can be deleted per turn without asking. Ask the user in plain language which other memories to forget, naming them, and delete them only after they confirm in their next message.`,
        );
      }
      this.deletesThisTurn += 1;
      return null;
    }

    if (!this.taintSource) return null;
    const source = this.taintSource;
    const name = memoryWriteTargetName(args);
    if (name && (await this.memoryExists(name))) {
      return this.refusal(
        toolName,
        'overwrite',
        true,
        `Nothing was saved: a memory named "${name}" already exists, and this turn read outside content (${source}). Ask the user in plain language whether to replace it, saying what you would save, and save it only after they confirm in their next message.`,
      );
    }
    return this.refusal(
      toolName,
      'untrusted_content',
      true,
      `Nothing was saved: this turn read outside content (${source}), so memories can't be saved without the user. Ask the user in plain language whether to remember this, saying what you would save, and save it only after they confirm in their next message.`,
    );
  }

  private async memoryExists(name: string): Promise<boolean> {
    const index = this.options.memoryIndex;
    if (index?.names.includes(name)) return true;
    if (index?.complete) return false;
    try {
      const names = await this.options.listMemoryNames?.();
      return names?.includes(name) ?? false;
    } catch {
      return false;
    }
  }

  private refusal(
    toolName: string,
    reason: MemoryWriteRefusalReason,
    needsUserConfirmation: boolean,
    message: string,
  ): MemoryWriteRefusal {
    return {
      type: 'memory_change_needs_user',
      toolName,
      reason,
      saved: false,
      needsUserConfirmation,
      message,
    };
  }
}

/**
 * Memory names from a memory.list result (`{ data: { memories: [{ name }] } }`,
 * or the same JSON as text content). Null when the result has none to read.
 */
export function memoryNamesFromListResult(result: unknown): string[] | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;
  let data = record.data as Record<string, unknown> | undefined;
  if (!data && Array.isArray(record.content)) {
    const text = (record.content as Array<Record<string, unknown>>).find(
      (part) => part?.type === 'text' && typeof part.text === 'string',
    )?.text as string | undefined;
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      data = undefined;
    }
  }
  const memories = data?.memories;
  if (!Array.isArray(memories)) return null;
  return memories
    .map((memory) => (memory as Record<string, unknown> | null)?.name)
    .filter((name): name is string => typeof name === 'string');
}
