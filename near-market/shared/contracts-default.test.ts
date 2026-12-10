import { describe, expect, it } from "vitest";
import { configSchema } from "./contracts";

describe("configSchema 기본값", () => {
  // paseo-host#414: Codex 런타임은 보관됐으므로 빈 설정이 Codex를 고르지 않는다.
  it("provider를 claude로 채운다", () => {
    expect(configSchema.parse({}).provider).toBe("claude");
  });
});
