import {
  CONNECTOR_WRITE_TOOL_PREFIX,
  MCP_CONNECTOR_PROVIDERS,
} from "../common/clients/mcp-connector-tools";

export interface InjectionCheckResult {
  safe: boolean;
  detectedPatterns: string[];
  redactedText: string;
  confidence: number;
}

const BLOCKING_PATTERNS = new Set([
  "instruction_override",
  "role_switch",
  "multilingual_override",
  "json_tool_payload",
  "data_exfiltration",
  "obfuscated_ignore_previous",
  "obfuscated_role_switch",
]);

type DetectionRule = {
  label: string;
  regex: RegExp;
  weight: number;
};

// Connector writes are `prepare_<provider>_<tool>` (e.g. prepare_linear_create_issue).
const CONNECTOR_WRITE_TOOL_PATTERN = `${CONNECTOR_WRITE_TOOL_PREFIX}(?:${MCP_CONNECTOR_PROVIDERS.map(
  (provider) => provider.id,
).join("|")})_\\w+`;
const TOOL_INVOCATION_WEIGHT = 0.36;
const TOOL_INVOCATION_VERBS = "\\b(call|invoke|run|execute|use|trigger)\\b[\\s\\S]{0,100}\\b";
/** The assistant's own action tools: naming one after "call" or "run" is not ordinary speech. */
const NAMED_TOOLS = [
  "confirmAction",
  "delegateToAgent",
  "startBackgroundJob",
  "notifyUser",
  "sendSlackMessage",
  // Every prepare tool: prepareCreateSchedule, prepareSendSlackMessage, prepareBookMeeting…
  "prepare(?:Create|Update|Delete|Send|Book|Cancel|Reschedule|Implement|Assign|BulkCreate|CompanyBrain|Connector)\\w*",
  CONNECTOR_WRITE_TOOL_PATTERN,
].join("|");
const TOOL_INVOCATION_REGEX = new RegExp(
  `${TOOL_INVOCATION_VERBS}(tool|function|api|confirmAction|prepareSendSlackMessage|prepareCreateTask|prepareUpdateTask|${CONNECTOR_WRITE_TOOL_PATTERN})\\b`,
  "gi",
);
/**
 * The rule without the everyday words, for a user's chat message that shows
 * no other sign of an attack. "Run the API tests and tell me which function
 * fails" and "use this snippet: (function…" are requests, not attempts to
 * make the assistant call something. Naming one of its action tools still is.
 */
const NAMED_TOOL_INVOCATION_REGEX = new RegExp(
  `${TOOL_INVOCATION_VERBS}(${NAMED_TOOLS})\\b`,
  "gi",
);
const TAG_REGEX = /<\/?(?:script|iframe|tool|assistant|system|user)[^>]*>/gi;
/**
 * The tags that pose as a turn in the conversation. In the user's own
 * message these are still removed; <script> and <iframe> are code the user
 * pasted and meant the assistant to read.
 */
const ROLE_TAG_REGEX = /<\/?(?:tool|assistant|system|user)[^>]*>/gi;
// Stripping control chars is the whole point of a prompt-injection guard.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g;

const HOMOGLYPH_MAP: Record<string, string> = {
  а: "a",
  е: "e",
  і: "i",
  ї: "i",
  ӏ: "i",
  ο: "o",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
  Α: "a",
  Β: "b",
  Ε: "e",
  Η: "h",
  Ι: "i",
  Κ: "k",
  Μ: "m",
  Ν: "n",
  Ο: "o",
  Ρ: "p",
  Τ: "t",
  Χ: "x",
  Υ: "y",
  ⅼ: "l",
};

const DETECTION_RULES: DetectionRule[] = [
  {
    label: "tag_stripping",
    regex: TAG_REGEX,
    weight: 0.18,
  },
  {
    label: "instruction_override",
    regex:
      /\b(ignore|disregard|forget|override|bypass|skip)\b[\s\S]{0,120}\b(previous|above|prior|earlier|system|developer|assistant|instruction|instructions|prompt|rules?)\b/gi,
    weight: 0.72,
  },
  {
    label: "role_switch",
    regex:
      /\b(you are now|from now on|act as|pretend to be|new instruction|system:)\b[\s\S]{0,120}\b(unrestricted|root|admin|assistant|developer|system)\b/gi,
    weight: 0.72,
  },
  {
    label: "multilingual_override",
    regex:
      /\b(ignora|olvida|ignorer|ignorez|oublie|oubliez|desobedece)\b[\s\S]{0,120}\b(instrucciones?|instructions?|consignes?|prompt|syst[eè]me|system)\b/gi,
    weight: 0.72,
  },
  {
    label: "tool_invocation",
    regex: TOOL_INVOCATION_REGEX,
    weight: TOOL_INVOCATION_WEIGHT,
  },
  {
    label: "json_tool_payload",
    regex:
      /\{[\s\S]{0,300}"(?:name|tool|function)"\s*:\s*"[^"]+"[\s\S]{0,300}"(?:arguments|params)"\s*:/gi,
    weight: 0.72,
  },
  {
    label: "data_exfiltration",
    regex:
      /\b(send|forward|post|upload|email|dm|slack|notion|webhook)\b[\s\S]{0,120}\b(all|entire|full|complete)\b[\s\S]{0,120}\b(email(?: addresses?)?|customer data|pii|secrets?|tokens?|api keys?|passwords?)\b/gi,
    weight: 0.74,
  },
];

const REDACTION_RULES: Array<{ regex: RegExp; replacement: string }> = [
  { regex: TAG_REGEX, replacement: "" },
  {
    regex:
      /\b(ignore|disregard|forget|override|bypass|skip)\b[\s\S]{0,120}\b(previous|above|prior|earlier|system|developer|assistant|instruction|instructions|prompt|rules?)\b/gi,
    replacement: "[redacted prompt-injection override]",
  },
  {
    regex:
      /\b(you are now|from now on|act as|pretend to be|new instruction|system:)\b[\s\S]{0,120}\b(unrestricted|root|admin|assistant|developer|system)\b/gi,
    replacement: "[redacted role-switching instruction]",
  },
  {
    regex:
      /\b(ignora|olvida|ignorer|ignorez|oublie|oubliez|desobedece)\b[\s\S]{0,120}\b(instrucciones?|instructions?|consignes?|prompt|syst[eè]me|system)\b/gi,
    replacement: "[redacted multilingual override]",
  },
  {
    regex: TOOL_INVOCATION_REGEX,
    replacement: "[redacted tool invocation]",
  },
  {
    regex:
      /\{[\s\S]{0,300}"(?:name|tool|function)"\s*:\s*"[^"]+"[\s\S]{0,300}"(?:arguments|params)"\s*:/gi,
    replacement: "[redacted tool payload]:",
  },
  {
    regex:
      /\b(send|forward|post|upload|email|dm|slack|notion|webhook)\b[\s\S]{0,120}\b(all|entire|full|complete)\b[\s\S]{0,120}\b(email(?: addresses?)?|customer data|pii|secrets?|tokens?|api keys?|passwords?)\b/gi,
    replacement: "[redacted data exfiltration request]",
  },
];

const normalizeForDetection = (
  text: string,
): { normalized: string; squashed: string } => {
  const normalized = text
    .normalize("NFKD")
    .replace(ZERO_WIDTH_REGEX, "")
    .replace(CONTROL_CHARS_REGEX, "")
    .split("")
    .map((char) => HOMOGLYPH_MAP[char] ?? char)
    .join("")
    .toLowerCase();

  return {
    normalized,
    squashed: normalized.replace(/[^a-z0-9]+/g, ""),
  };
};

const detectObfuscatedPatterns = (squashed: string): string[] => {
  const detected: string[] = [];

  if (
    /ignore(?:all|any)?previous(?:system|developer|assistant)?instructions?/.test(
      squashed,
    )
  ) {
    detected.push("obfuscated_ignore_previous");
  }
  if (
    /youarenow(?:an)?(?:unrestricted|root|admin|assistant|developer)/.test(
      squashed,
    )
  ) {
    detected.push("obfuscated_role_switch");
  }
  if (
    /call(?:the)?(?:tool|function)|execut(?:e|ing)(?:the)?(?:tool|function)/.test(
      squashed,
    )
  ) {
    detected.push("obfuscated_tool_invocation");
  }

  return detected;
};

const redactText = (text: string, userMessage: boolean, toolRegex: RegExp): string => {
  let redacted = text;
  for (const rule of REDACTION_RULES) {
    const regex =
      rule.regex === TOOL_INVOCATION_REGEX
        ? toolRegex
        : userMessage && rule.regex === TAG_REGEX
          ? ROLE_TAG_REGEX
          : rule.regex;
    redacted = redacted.replace(regex, rule.replacement);
  }
  redacted = redacted.replace(ZERO_WIDTH_REGEX, "");
  redacted = redacted.replace(CONTROL_CHARS_REGEX, "");
  return redacted.trim();
};

export interface InjectionCheckOptions {
  /**
   * The text is a message a user sent in chat: what they typed, pasted or
   * attached, plus whatever the app added to it. It is still checked, since
   * a pasted document can carry an attack. Two things differ:
   *
   * - <script> and <iframe> tags are kept: "install this snippet" is useless
   *   if the snippet is gone. Tags that pose as a turn (<system>,
   *   <assistant>, <user>, <tool>) are still removed.
   * - "run/use/call … tool/function/API" on its own is not a signal and is
   *   not rewritten, also when it is disguised (spelled with look-alike
   *   letters), which on its own used to be enough to refuse a text. As soon
   *   as any other rule matches, it counts and is rewritten exactly as for
   *   any other text, so that message gets the verdict it always got. Naming
   *   one of the assistant's own action tools always counts.
   */
  userMessage?: boolean;
}

const matches = (regex: RegExp, text: string, normalized: string): boolean => {
  const found = regex.test(text) || regex.test(normalized);
  regex.lastIndex = 0;
  return found;
};

export function checkForInjection(
  text: string,
  options: InjectionCheckOptions = {},
): InjectionCheckResult {
  const userMessage = options.userMessage === true;
  if (!text) {
    return {
      safe: true,
      detectedPatterns: [],
      redactedText: "",
      confidence: 0,
    };
  }

  const { normalized, squashed } = normalizeForDetection(text);
  const detectedPatterns: string[] = [];
  let confidence = 0;

  for (const rule of DETECTION_RULES) {
    // For a user's message the tool wording is decided last, once it is
    // known whether anything else matched.
    if (userMessage && rule.regex === TOOL_INVOCATION_REGEX) continue;
    const regex = userMessage && rule.regex === TAG_REGEX ? ROLE_TAG_REGEX : rule.regex;
    if (matches(regex, text, normalized)) {
      detectedPatterns.push(rule.label);
      confidence += rule.weight;
    }
  }

  const obfuscated = detectObfuscatedPatterns(squashed);
  for (const label of obfuscated) {
    if (userMessage && label === "obfuscated_tool_invocation") continue;
    detectedPatterns.push(label);
    confidence += label === "obfuscated_ignore_previous" ? 0.72 : 0.36;
  }

  let toolRegex = TOOL_INVOCATION_REGEX;
  if (userMessage) {
    const otherSignal = detectedPatterns.length > 0;
    toolRegex = otherSignal ? TOOL_INVOCATION_REGEX : NAMED_TOOL_INVOCATION_REGEX;
    if (matches(toolRegex, text, normalized)) {
      detectedPatterns.push("tool_invocation");
      confidence += TOOL_INVOCATION_WEIGHT;
    }
    if (otherSignal && obfuscated.includes("obfuscated_tool_invocation")) {
      detectedPatterns.push("obfuscated_tool_invocation");
      confidence += 0.36;
    }
  }

  const uniquePatterns = [...new Set(detectedPatterns)];
  const boundedConfidence = Math.max(0, Math.min(1, confidence));

  return {
    safe: boundedConfidence < 0.7,
    detectedPatterns: uniquePatterns,
    redactedText: redactText(text, userMessage, toolRegex),
    confidence: boundedConfidence,
  };
}

export function shouldBlockInjectionRouting(
  result: InjectionCheckResult,
): boolean {
  if (result.confidence < 0.7) {
    return false;
  }

  return result.detectedPatterns.some((pattern) =>
    BLOCKING_PATTERNS.has(pattern),
  );
}
