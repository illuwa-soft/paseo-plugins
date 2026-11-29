export const ENFORCED_PROVIDERS = new Set(["claude", "codex"]);

export const BROWSER_ONLY_ENV = { PASEO_BROWSER_ONLY: "1" } as const;

export const BROWSER_INSTRUCTION = [
  "Paseo browser policy: the Paseo browser (mcp__paseo__browser_*) is your default way to see the web.",
  "- After a web search, open the pages you rely on in a Paseo browser tab and read them there before citing them.",
  "- When the user should see, check, or take over something on a page (a login, a form, a UI you built, a local dev server), open it in a Paseo tab and tell them which tab.",
  "- To verify a web app you changed, navigate, snapshot, and screenshot it in a Paseo tab.",
  "- curl is fine for raw API data; web search itself stays as is.",
].join("\n");

export const GUARD_INSTRUCTION =
  "WebFetch, the browse MCP, chrome-devtools, Claude in Chrome, built-in browsers, and shell `open <url>` are denied by a PreToolUse guard while PASEO_BROWSER_ONLY=1.";

export type SessionOpenRequest = {
  provider: string;
  env?: Record<string, string>;
  appendSystemPrompt?: string[];
};

/**
 * Every provider gets the browser instruction; only providers whose base has the PreToolUse
 * guard installed (Claude Code, Codex) get the guard flag and the sentence describing it.
 */
export function applyBrowserPolicy<R extends SessionOpenRequest>(
  request: R,
  baseProvider: (provider: string) => string,
): R & Pick<SessionOpenRequest, "env"> & { appendSystemPrompt: string[] } {
  const enforced = ENFORCED_PROVIDERS.has(baseProvider(request.provider));
  const appendSystemPrompt = [
    ...(request.appendSystemPrompt ?? []),
    enforced ? `${BROWSER_INSTRUCTION}\n${GUARD_INSTRUCTION}` : BROWSER_INSTRUCTION,
  ];
  if (!enforced) return { ...request, appendSystemPrompt };
  return { ...request, env: { ...request.env, ...BROWSER_ONLY_ENV }, appendSystemPrompt };
}
