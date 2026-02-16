import type { ToolDefinition } from '../ai';

const TOOL_PICKER_JSON_REGEX = /```(?:json)?\s*([\s\S]*?)\s*```/;
const TOOL_PICKER_OBJECT_REGEX = /(\{[\s\S]*\})/;

const normalizeToolList = (
  tools: string[],
  allowedTools: string[],
): string[] => {
  const allowedSet = new Set(allowedTools);
  const normalized: string[] = [];

  for (const tool of tools) {
    if (allowedSet.has(tool) && !normalized.includes(tool)) {
      normalized.push(tool);
    }
  }

  return normalized;
};

export const parseToolPickerResponse = (
  response: string,
  allowedTools: string[],
): string[] => {
  const trimmed = response.trim();
  const codeBlockMatch = trimmed.match(TOOL_PICKER_JSON_REGEX);
  const jsonMatch = codeBlockMatch
    ? codeBlockMatch[1]
    : trimmed.match(TOOL_PICKER_OBJECT_REGEX)?.[1];

  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch) as { tools?: unknown };
      if (Array.isArray(parsed.tools)) {
        const tools = parsed.tools.filter(
          (tool): tool is string => typeof tool === 'string',
        );
        return normalizeToolList(tools, allowedTools);
      }
    } catch {
      // Fall through to heuristic matching
    }
  }

  const matches = allowedTools.filter((tool) =>
    new RegExp(`\\b${tool}\\b`).test(trimmed),
  );
  return normalizeToolList(matches, allowedTools);
};

export const buildToolPickerPrompt = (
  message: string,
  intent: string,
  tools: Record<string, ToolDefinition>,
  maxTools: number,
): string => {
  const toolLines = Object.entries(tools)
    .map(([name, def]) => `- ${name}: ${def.description}`)
    .join('\n');

  return `You are a tool routing assistant.
Pick the most relevant tools for the user message.

Rules:
- Only choose from the allowed tool list below
- Pick up to ${maxTools} tools
- If none apply, return an empty array

User message: "${message}"
Intent: ${intent}

Allowed tools:
${toolLines}

Respond with ONLY valid JSON:
{"tools":["toolA","toolB"]}`.trim();
};
