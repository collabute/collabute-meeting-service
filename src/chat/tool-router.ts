import type { ToolDefinition } from '../ai';

const TOOL_PICKER_JSON_REGEX = /```(?:json)?\s*([\s\S]*?)\s*```/;
const TOOL_PICKER_OBJECT_REGEX = /(\{[\s\S]*\})/;

const normalizeToolList = (tools: string[], allowedTools: string[]): string[] => {
  const allowedSet = new Set(allowedTools);
  const normalized: string[] = [];

  for (const tool of tools) {
    if (allowedSet.has(tool) && !normalized.includes(tool)) {
      normalized.push(tool);
    }
  }

  return normalized;
};

export const parseToolPickerResponse = (response: string, allowedTools: string[]): string[] => {
  const trimmed = response.trim();
  const codeBlockMatch = trimmed.match(TOOL_PICKER_JSON_REGEX);
  const jsonMatch = codeBlockMatch
    ? codeBlockMatch[1]
    : trimmed.match(TOOL_PICKER_OBJECT_REGEX)?.[1];

  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch) as { tools?: unknown };
      if (Array.isArray(parsed.tools)) {
        const tools = parsed.tools.filter((tool): tool is string => typeof tool === 'string');
        return normalizeToolList(tools, allowedTools);
      }
    } catch {
      // Fall through to heuristic matching
    }
  }

  const matches = allowedTools.filter((tool) => new RegExp(`\\b${tool}\\b`).test(trimmed));
  return normalizeToolList(matches, allowedTools);
};

export const buildToolPickerPrompt = (
  message: string,
  intent: string,
  tools: Record<string, ToolDefinition>,
  maxTools: number,
  options?: {
    candidateIntents?: string[];
    mixedIntent?: boolean;
  },
): string => {
  const toolLines = Object.entries(tools)
    .map(([name, def]) => `- ${name}: ${def.description}`)
    .join('\n');
  const candidateLine =
    options?.candidateIntents && options.candidateIntents.length > 0
      ? `Candidate intents: ${options.candidateIntents.join(', ')}`
      : 'Candidate intents: none';
  const mixedIntentRule = options?.mixedIntent
    ? `- This is a mixed-domain request. Choose tools for the user's requested action first, then supporting context tools.
- If the user explicitly asks to create, update, or assign tasks, keep the relevant task mutation tool even when the task title or description mentions Vercel, Slack, meetings, billing, deployments, logs, APIs, or other product domains.
- Mentions of another domain inside task content describe the subject of the task, not the tool family to use.`
    : '';

  return `You are a tool routing assistant.
Pick the most relevant tools for the user message.

Rules:
- Only choose from the allowed tool list below
- Pick up to ${maxTools} tools
- If none apply, return an empty array
${mixedIntentRule}

User message: "${message}"
Primary intent: ${intent}
${candidateLine}

Allowed tools:
${toolLines}

Respond with ONLY valid JSON:
{"tools":["toolA","toolB"]}`.trim();
};
