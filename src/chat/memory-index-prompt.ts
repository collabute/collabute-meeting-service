import type { MemoryIndex } from '../common/clients/gateway-memory.client';
import {
  FLOW_MEMORY_LIST_TOOL_NAME,
  FLOW_MEMORY_READ_TOOL_NAME,
} from '../common/clients/mcp-memory-tools';

/** About 4 KB: the index rides along on every turn, so it stays a pointer list. */
export const MEMORY_INDEX_PROMPT_MAX_BYTES = 4 * 1024;

const ENTRY_FIELD_MAX_CHARS = 200;

function oneLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > ENTRY_FIELD_MAX_CHARS
    ? `${flat.slice(0, ENTRY_FIELD_MAX_CHARS - 1)}…`
    : flat;
}

function bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * The user's memory index (one line per memory: name, type, description) as a
 * system prompt section, capped at MEMORY_INDEX_PROMPT_MAX_BYTES. Flow reads a
 * full memory by name with the memory read tool. Null when there is nothing to show.
 */
export function buildMemoryIndexPromptSection(index: MemoryIndex | undefined): string | null {
  if (!index || !Array.isArray(index.entries) || index.entries.length === 0) return null;

  const heading = `## Things you remember about this user (use ${FLOW_MEMORY_READ_TOOL_NAME} for details)`;
  const total = Math.max(index.total ?? 0, index.entries.length);
  const lines: string[] = [];
  let used = bytes(heading);
  // Room for the "N more" line, so adding it never pushes past the cap.
  const reserve = 80;

  for (const entry of index.entries) {
    const name = oneLine(entry?.name);
    if (!name) continue;
    const type = oneLine(entry.type);
    const description = oneLine(entry.description);
    const line = `- ${name}${type ? ` (${type})` : ''}${description ? `: ${description}` : ''}`;
    const lineBytes = bytes(line) + 1;
    if (used + lineBytes + reserve > MEMORY_INDEX_PROMPT_MAX_BYTES) break;
    lines.push(line);
    used += lineBytes;
  }
  if (lines.length === 0) return null;

  const omitted = total - lines.length;
  if (omitted > 0) {
    lines.push(`- …and ${omitted} more not shown (list them all with ${FLOW_MEMORY_LIST_TOOL_NAME}).`);
  }
  return [heading, ...lines].join('\n');
}
