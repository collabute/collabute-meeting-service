import {
  FLOW_MEMORY_LIST_TOOL_NAME,
  FLOW_MEMORY_READ_TOOL_NAME,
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
 * - Saved memories were written in earlier chats, possibly from outside
 *   content, so once the turn has read one (memory_read) or listed them
 *   (memory_list), deletes ask the user first, and memory_write only updates
 *   the one memory the turn read, by its name ("read X, then update X").
 * - Where every follow-up carries the same outside content (a Slack or Teams
 *   thread's history), confirming there can't work: the user is pointed at
 *   the Collabute app or a new direct message to Flow instead.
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
  /**
   * Every later message in this conversation will carry `taintedBy` too (a
   * Slack or Teams thread's history), so the user can't confirm here.
   */
  taintPersists?: boolean;
  /**
   * Where the user can ask for the change instead, when `taintPersists`
   * (e.g. "the Home chat" for a meeting chat). Defaults to the app or a new DM.
   */
  confirmElsewhere?: string;
  /** Nobody is watching the run: memories are never changed. */
  unattended?: boolean;
  /** Names from the turn's memory index, to tell a new memory from an overwrite. */
  memoryIndex?: MemoryIndexNames | null;
}

export type MemoryWriteRefusalReason =
  | 'untrusted_content'
  | 'overwrite'
  | 'second_delete'
  | 'after_memory_read'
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

/** The name memory.read and memory.delete act on. */
function memoryTargetName(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const name = (args as Record<string, unknown>).name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/** What a tool call gave the model: its result, or an error it threw. */
export type ToolOutcome = { result: unknown } | { failed: true };

/**
 * How a memory_read went: 'found' when the gateway returned the memory
 * (`{ data: { memory } }`), 'failed' when it clearly didn't (it threw, or
 * returned an MCP error, a tool error or a connect prompt), 'unknown' otherwise.
 */
function memoryReadOutcome(outcome: ToolOutcome | undefined): 'found' | 'failed' | 'unknown' {
  if (!outcome) return 'unknown';
  if ('failed' in outcome) return 'failed';
  const result = outcome.result;
  if (!result || typeof result !== 'object') return 'unknown';
  const record = result as Record<string, unknown>;
  if (record.isError === true || record.type === 'tool_error' || record.type === 'connect_prompt') {
    return 'failed';
  }
  const data = record.data as Record<string, unknown> | undefined;
  const memory = data && typeof data === 'object' ? data.memory : undefined;
  return memory && typeof memory === 'object' ? 'found' : 'unknown';
}

/** One per turn: ChatService.buildTools makes a new one for every run. */
export class MemoryWriteGuard {
  private taintSource: string | null;
  private deletesThisTurn = 0;
  /** The first memory tool whose output reached the model this turn. */
  private memoryToolSeen: string | null = null;
  private memoryReadSeen = false;
  /** Names memory_read returned a memory for this turn. */
  private readonly memoriesRead = new Set<string>();

  constructor(private readonly options: MemoryWriteGuardOptions = {}) {
    this.taintSource = options.taintedBy ?? null;
  }

  /** What first tainted the turn, or null while it is clean. */
  get taintedBy(): string | null {
    return this.taintSource;
  }

  /**
   * Records that a tool's output (called with `args`) reached the model this
   * turn. Without `outcome`, a memory_read counts as having read a memory
   * whose name isn't known.
   */
  noteToolOutput(toolName: string, args?: unknown, outcome?: ToolOutcome): void {
    if (toolName === FLOW_MEMORY_READ_TOOL_NAME) {
      const read = memoryReadOutcome(outcome);
      // A failed read showed the model no saved memory.
      if (read !== 'failed') {
        this.memoryToolSeen ??= toolName;
        this.memoryReadSeen = true;
        const name = memoryTargetName(args);
        if (read === 'found' && name) this.memoriesRead.add(name);
      }
    } else if (toolName === FLOW_MEMORY_LIST_TOOL_NAME) {
      this.memoryToolSeen ??= toolName;
    }
    if (this.taintSource || !toolOutputTaintsTurn(toolName)) return;
    this.taintSource = toolName;
  }

  /**
   * Null when the call may run; otherwise the result to give the model
   * instead of running it.
   */
  check(toolName: string, args: unknown): MemoryWriteRefusal | null {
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
      const name = memoryTargetName(args);
      const target = name ? `"${name}"` : 'this memory';
      if (this.taintSource) {
        return this.refusal(
          toolName,
          'untrusted_content',
          true,
          `${target} was not deleted: this turn read outside content (${this.taintSource}), so memories can't be deleted without the user. ${this.askUser(`whether to forget ${target},`, 'delete it', 'forget')}`,
        );
      }
      if (this.memoryToolSeen) {
        return this.refusal(
          toolName,
          'after_memory_read',
          true,
          `${target} was not deleted: this turn read saved memories (${this.memoryToolSeen}), and what they say can't decide what gets deleted. Ask the user in plain language whether to forget ${target}, and delete it only after they confirm in their next message.`,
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

    const name = memoryWriteTargetName(args);
    if (!this.taintSource) {
      if (!this.memoryReadSeen || this.mayUpdateReadMemory(args)) return null;
      const target = name ? `"${name}"` : 'this memory';
      const read =
        [...this.memoriesRead].map((readName) => `"${readName}"`).join(', ') || 'a saved memory';
      return this.refusal(
        toolName,
        'after_memory_read',
        true,
        `Nothing was saved: this turn read ${read}, and only the one memory it read can be updated without the user, by its name. Ask the user in plain language whether to save ${target}, saying what you would save, and save it only after they confirm in their next message.`,
      );
    }
    const source = this.taintSource;
    if (name && this.options.memoryIndex?.names.includes(name)) {
      return this.refusal(
        toolName,
        'overwrite',
        true,
        `Nothing was saved: a memory named "${name}" already exists, and this turn read outside content (${source}). ${this.askUser('whether to replace it, saying what you would save,', 'save it', 'save')}`,
      );
    }
    return this.refusal(
      toolName,
      'untrusted_content',
      true,
      `Nothing was saved: this turn read outside content (${source}), so memories can't be saved without the user. ${this.askUser('whether to remember this, saying what you would save,', 'save it', 'save')}`,
    );
  }

  /**
   * "Read X, then update X": the turn read exactly one memory, and the write
   * names it explicitly. A memory that was read can't steer a change to
   * another one, and a title alone could be made to collide with its name.
   */
  private mayUpdateReadMemory(args: unknown): boolean {
    if (this.memoriesRead.size !== 1) return false;
    const name = memoryTargetName(args);
    return name !== null && this.memoriesRead.has(name);
  }

  /** How the model should get the user's go-ahead for a refused change. */
  private askUser(question: string, action: string, verb: string): string {
    if (this.options.taintPersists) {
      const elsewhere =
        this.options.confirmElsewhere ??
        'in the Collabute app or in a new direct message to Flow';
      return `Every message in this conversation carries that content, so confirming here won't work either. Tell the user in plain language what you would ${verb}, and that they can ask for it ${elsewhere}.`;
    }
    return `Ask the user in plain language ${question} and ${action} only after they confirm in their next message.`;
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
