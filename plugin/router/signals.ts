// Signals read from the session itself: failed commands, failing tests, repeated edits of the
// same file, turns without progress, and touched paths (for floors). Nothing here calls a model.

import type { Policy } from "./policy.ts";

type AnyMessage = {
  role: string;
  content?: unknown;
  toolName?: string;
  isError?: boolean;
  usage?: any;
  timestamp?: number;
  provider?: string;
  model?: string;
};

export interface Features {
  userCalls: number; // assistant responses so far
  taskChars: number;
  taskExcerpt: string;
  failedCommandsInWindow: number;
  failingTests: boolean;
  passingTests: boolean;
  maxSameFileEdits: number;
  turnsWithoutProgress: number;
  callsSinceTestsPassed: number; // LLM calls since a test run last passed (or since the start)
  cleanToolResultsStreak: number;
  touchedPaths: string[];
  thinkingBlocksInHistory: number;
  prefixTokensEstimate: number;
  lastPromptTokens: number; // prompt tokens (input + cache read + cache write) of the latest response
  lastOutputTokens: number;
  lastResponseAt?: number; // ms epoch of the latest response
  lastResponseModel?: string; // "provider/id"
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: any) =>
      b?.type === "text"
        ? b.text
        : b?.type === "thinking"
          ? b.thinking
          : b?.type === "toolCall"
            ? JSON.stringify(b.arguments ?? {})
            : "",
    )
    .join("\n");
}

const FAIL_TESTS =
  /(\b\d+ failed\b|\bFAILED\b|AssertionError|Traceback \(most recent call last\)|\bERROR\b collecting)/;
const PASS_TESTS = /\b\d+ passed\b/;
const PATH_KEYS = ["path", "file_path", "filePath"];

export function readFeatures(
  messages: readonly AnyMessage[],
  policy: Policy,
): Features {
  const users = messages.filter((m) => m.role === "user");
  const task = text(users[0]?.content ?? "");
  const assistants = messages.filter((m) => m.role === "assistant");
  const toolResults = messages.filter((m) => m.role === "toolResult");

  const window = toolResults.slice(-policy.step_up.failed_commands.window);
  const failedCommandsInWindow = window.filter(
    (m) => m.toolName === "bash" && m.isError,
  ).length;

  const lastBash = [...toolResults]
    .reverse()
    .find((m) => m.toolName === "bash");
  const lastBashText = lastBash ? text(lastBash.content) : "";
  const failingTests = FAIL_TESTS.test(lastBashText);
  const passingTests = PASS_TESTS.test(lastBashText) && !failingTests;

  // Calls since a bash result last showed passing tests (or since the start).
  let callsSinceTestsPassed = 0;
  for (const m of messages) {
    if (m.role === "assistant") callsSinceTestsPassed++;
    else if (m.role === "toolResult" && m.toolName === "bash") {
      const t = text(m.content);
      if (PASS_TESTS.test(t) && !FAIL_TESTS.test(t)) callsSinceTestsPassed = 0;
    }
  }

  let cleanToolResultsStreak = 0;
  for (const m of [...toolResults].reverse()) {
    if (m.isError) break;
    cleanToolResultsStreak++;
  }

  const editCounts = new Map<string, number>();
  const touched = new Set<string>();
  let turnsWithoutProgress = 0;
  for (const a of assistants) {
    let edited = false;
    for (const b of (Array.isArray(a.content) ? a.content : []) as any[]) {
      if (b?.type !== "toolCall") continue;
      const args = b.arguments ?? {};
      for (const k of PATH_KEYS)
        if (typeof args[k] === "string") touched.add(args[k]);
      if (typeof args.command === "string")
        for (const p of args.command.match(/[\w./-]+\/[\w.-]+/g) ?? [])
          touched.add(p);
      if (b.name === "edit" || b.name === "write") {
        const p =
          PATH_KEYS.map((k) => args[k]).find((v) => typeof v === "string") ??
          "?";
        editCounts.set(p, (editCounts.get(p) ?? 0) + 1);
        edited = true;
      }
    }
    turnsWithoutProgress = edited ? 0 : turnsWithoutProgress + 1;
  }
  // Paths named in the task text count too: text can raise a floor, never lower one.
  for (const p of task.match(/[\w./-]+\/[\w.-]+/g) ?? []) touched.add(p);

  const thinkingBlocksInHistory = assistants.reduce(
    (n, a) =>
      n +
      ((Array.isArray(a.content) ? a.content : []) as any[]).filter(
        (b) => b?.type === "thinking",
      ).length,
    0,
  );

  const last = assistants.at(-1);
  const u = last?.usage ?? {};
  const lastPromptTokens =
    (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  const lastOutputTokens = u.output ?? 0;
  // Tokens added since the latest response (tool results, new user text), estimated at 4 chars per token.
  const lastIdx = last ? messages.lastIndexOf(last) : -1;
  const newChars = messages
    .slice(lastIdx + 1)
    .reduce((n, m) => n + text(m.content).length, 0);
  const prefixTokensEstimate = last
    ? lastPromptTokens + lastOutputTokens + Math.ceil(newChars / 4)
    : Math.ceil(messages.reduce((n, m) => n + text(m.content).length, 0) / 4);

  return {
    userCalls: assistants.length,
    taskChars: task.length,
    taskExcerpt: task.slice(0, 2000),
    failedCommandsInWindow,
    failingTests,
    passingTests,
    maxSameFileEdits: Math.max(0, ...editCounts.values()),
    turnsWithoutProgress,
    callsSinceTestsPassed,
    cleanToolResultsStreak,
    touchedPaths: [...touched].slice(0, 200),
    thinkingBlocksInHistory,
    prefixTokensEstimate,
    lastPromptTokens,
    lastOutputTokens,
    lastResponseAt: last?.timestamp,
    lastResponseModel: last ? `${last.provider}/${last.model}` : undefined,
  };
}

/** Step-up signals that fired, by name. */
export function firedSignals(f: Features, policy: Policy): string[] {
  const s = policy.step_up;
  const fired: string[] = [];
  if (f.failedCommandsInWindow >= s.failed_commands.count)
    fired.push(
      `failed_commands(${f.failedCommandsInWindow} in last ${s.failed_commands.window})`,
    );
  if (s.failing_tests && f.failingTests) fired.push("failing_tests");
  if (f.maxSameFileEdits >= s.same_file_edits)
    fired.push(`same_file_edited(${f.maxSameFileEdits}x)`);
  if (f.turnsWithoutProgress >= s.turns_without_progress)
    fired.push(`no_progress(${f.turnsWithoutProgress} turns)`);
  if (f.callsSinceTestsPassed >= s.calls_without_passing_tests)
    fired.push(`no_passing_tests(${f.callsSinceTestsPassed} calls)`);
  return fired;
}
