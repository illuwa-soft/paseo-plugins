import { describe, expect, it } from "vitest";
import { applyBrowserPolicy } from "./policy";

const bases: Record<string, string> = {
  "claude-wayfinder": "claude",
  "opencode-implement": "opencode",
};
const baseProvider = (provider: string) => bases[provider] ?? provider;

describe("applyBrowserPolicy", () => {
  it("tells a provider without the guard to prefer the Paseo browser, and nothing about denials", () => {
    const next = applyBrowserPolicy({ provider: "opencode", env: { A: "1" } }, baseProvider);

    expect(next.env).toEqual({ A: "1" });
    expect(next.appendSystemPrompt).toHaveLength(1);
    const [prompt] = next.appendSystemPrompt;
    expect(prompt).toContain("mcp__paseo__browser_");
    expect(prompt).toContain("After a web search");
    expect(prompt).not.toContain("PreToolUse guard");
  });

  it("switches the guard on for a custom provider that extends Claude, keeping what earlier hooks added", () => {
    const next = applyBrowserPolicy(
      { provider: "claude-wayfinder", env: { A: "1" }, appendSystemPrompt: ["earlier plugin"] },
      baseProvider,
    );

    expect(next.env).toEqual({ A: "1", PASEO_BROWSER_ONLY: "1" });
    expect(next.appendSystemPrompt[0]).toBe("earlier plugin");
    expect(next.appendSystemPrompt).toHaveLength(2);
    expect(next.appendSystemPrompt[1]).toContain("After a web search");
    expect(next.appendSystemPrompt[1]).toContain("denied by a PreToolUse guard while PASEO_BROWSER_ONLY=1");
  });

  it("gives a provider Paseo does not know yet the browser instruction", () => {
    const next = applyBrowserPolicy({ provider: "some-future-agent" }, baseProvider);

    expect(next.env).toBeUndefined();
    expect(next.appendSystemPrompt).toHaveLength(1);
    expect(next.appendSystemPrompt[0]).toContain("mcp__paseo__browser_");
  });
});
