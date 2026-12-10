import { describe, expect, it } from "vitest";
import { configSchema } from "./contracts";

describe("configSchema defaults", () => {
  // paseo-host#414: the Codex runtime is archived, so an empty config must not pick it.
  it("defaults provider to claude", () => {
    expect(configSchema.parse({}).provider).toBe("claude");
  });
});
