const TITLE_WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
];

export interface SessionTitlePromptSlice {
  assistantText: string;
  userText: string;
}

export const SESSION_TITLE_INSTRUCTIONS = [
  "请根据用户的提问与助手的回答，为这段对话拟定一个简练、贴切的会话标题。",
  "要求：",
  "- 使用与用户提问相同的语言（中文控制在 6～18 个字以内；英文控制在 3～7 个词）。",
  "- 聚焦具体作品、人物或核心议题，避免“关于……的讨论”等空泛套话。",
  "- 只输出标题本身，不要加引号、“标题：”前缀、换行或句末句号。",
].join("\n");

export function formatSessionTitlePrompt(
  slice: SessionTitlePromptSlice,
): string {
  return [
    `用户提问：\n${slice.userText.trim().slice(0, 600)}`,
    `助手回答摘录：\n${slice.assistantText.trim().slice(0, 1000)}`,
  ].join("\n\n");
}

function stripSimpleInlineMarkdown(text: string): string {
  return text
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

export function sanitizeGeneratedTitle(raw: string): string | undefined {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;

  let cleaned = stripSimpleInlineMarkdown(firstLine)
    .replace(/^(?:标题|Title|主题)\s*[:：]\s*/i, "")
    .trim();

  for (const [open, close] of TITLE_WRAPPER_PAIRS) {
    if (
      cleaned.startsWith(open) &&
      cleaned.endsWith(close) &&
      cleaned.length > open.length + close.length
    ) {
      cleaned = cleaned.slice(open.length, -close.length).trim();
    }
  }

  cleaned = cleaned
    .replace(/[。！？.!?；;，,]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= 40) return cleaned;
  return `${cleaned.slice(0, 39).trimEnd()}…`;
}

/** Canonical single-boundary normalization for user/auto session titles (1..120 chars). */
export function normalizeSessionTitle(raw: string): string | undefined {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 120) return undefined;
  return clean;
}
