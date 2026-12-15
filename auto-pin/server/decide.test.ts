import { describe, expect, it } from "vitest";

import { decide, hasHumanMessage, SEEN_KEY } from "./decide";

const human = [{ type: "user_message", text: "이거 고쳐 줘" }];
const agent = { background: false, workspaceId: "w1" };
const fresh = { pinnedAt: null, metadata: {} };

describe("SEEN_KEY", () => {
  it("is the documented metadata key", () => {
    expect(SEEN_KEY).toBe("auto-pin.seenAt");
  });
});

describe("hasHumanMessage", () => {
  it("does not count a user_message without text", () => {
    expect(hasHumanMessage([{ type: "user_message" }])).toBe(false);
  });

  it("counts a user_message typed by a person", () => {
    expect(hasHumanMessage(human)).toBe(true);
  });

  it("ignores Hub's first prompt", () => {
    expect(hasHumanMessage([{ type: "user_message", text: "Hub execution: run the job" }])).toBe(false);
    expect(hasHumanMessage([{ type: "user_message", text: "  \nHub execution: x" }])).toBe(false);
  });

  it("counts a person's reply after Hub's prompt", () => {
    const items = [{ type: "user_message", text: "Hub execution: x" }, ...human];
    expect(hasHumanMessage(items)).toBe(true);
  });

  it("ignores agent messages and notifications the daemon turned into tool calls", () => {
    const items = [
      { type: "tool_call" },
      { type: "tool_call" },
      { type: "assistant_message", text: "done" },
      { type: "notification" },
    ];
    expect(hasHumanMessage(items)).toBe(false);
  });

  it("ignores an empty timeline", () => {
    expect(hasHumanMessage([])).toBe(false);
  });
});

describe("decide", () => {
  it("marks and pins a fresh workspace after a human message", () => {
    expect(decide({ agent, items: human, workspace: fresh })).toEqual({ action: "mark", pin: true });
  });

  it("marks but does not pin a workspace that is already pinned", () => {
    const workspace = { pinnedAt: "2026-01-01T00:00:00Z", metadata: {} };
    expect(decide({ agent, items: human, workspace })).toEqual({ action: "mark", pin: false });
  });

  it("does nothing once the marker exists, so an unpin is respected", () => {
    const workspace = { pinnedAt: null, metadata: { [SEEN_KEY]: "2026-01-01T00:00:00Z" } };
    expect(decide({ agent, items: human, workspace })).toEqual({ action: "skip" });
  });

  it("does nothing for a background agent", () => {
    expect(decide({ agent: { ...agent, background: true }, items: human, workspace: fresh })).toEqual({ action: "skip" });
  });

  it("does nothing for an agent without a workspace", () => {
    expect(decide({ agent: { ...agent, workspaceId: null }, items: human, workspace: fresh })).toEqual({ action: "skip" });
  });

  it("does nothing without a human message", () => {
    const items = [{ type: "user_message", text: "Hub execution: x" }, { type: "tool_call" }];
    expect(decide({ agent, items, workspace: fresh })).toEqual({ action: "skip" });
  });

  it("treats metadata that is null as unmarked", () => {
    expect(decide({ agent, items: human, workspace: { pinnedAt: undefined, metadata: null } })).toEqual({ action: "mark", pin: true });
  });
});
