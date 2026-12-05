import { describe, expect, it } from "vitest";

import { needsAttention, phaseLabel } from "./status";

describe("phaseLabel", () => {
  it("labels known phases in Korean", () => {
    expect(phaseLabel("polling")).toBe("조회 중");
    expect(phaseLabel("vault-locked")).toBe("Bitwarden 잠김");
    expect(phaseLabel("listening")).toBe("수신 대기");
    expect(phaseLabel("signature")).toBe("서명 불일치");
  });

  it("falls back to the raw value for an unknown phase", () => {
    expect(phaseLabel("something-new")).toBe("something-new");
  });
});

describe("needsAttention", () => {
  it("flags the phases a user has to act on", () => {
    expect(needsAttention("vault-locked")).toBe(true);
    expect(needsAttention("poll-failed")).toBe(true);
    expect(needsAttention("polling")).toBe(false);
    expect(needsAttention("disabled")).toBe(false);
  });
});
