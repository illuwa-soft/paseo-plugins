import { describe, expect, it, vi } from "vitest";
import { resolveModel } from "./agent";

describe("provider model selection", () => {
  it("uses the selectable provider default when model is empty", async () => {
    const listModels = vi.fn(async () => ({ provider: "codex", fetchedAt: "2026-12-04T00:00:00Z", requestId: "test", models: [{ provider: "codex", label: "Default", id: "default-model", isDefault: true, isSelectable: true }] }));
    expect(await resolveModel({ listModels }, "codex", "", "/workspace")).toBe("default-model");
    expect(listModels).toHaveBeenCalledWith("codex", { cwd: "/workspace" });
  });
  it("fails closed when the provider has no selectable default", async () => {
    const listModels = vi.fn(async () => ({ provider: "codex", fetchedAt: "2026-12-04T00:00:00Z", requestId: "test", models: [] }));
    await expect(resolveModel({ listModels }, "codex", "", "/workspace")).rejects.toThrow("provider_default_model_unavailable");
  });
  it("keeps an explicitly selected model without querying the provider", async () => {
    const listModels = vi.fn();
    expect(await resolveModel({ listModels }, "codex", "chosen", "/workspace")).toBe("chosen");
    expect(listModels).not.toHaveBeenCalled();
  });
});
