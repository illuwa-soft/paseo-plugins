import { describe, expect, it } from "vitest";

import { marketHealth, phaseLabel } from "./status";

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

describe("marketHealth", () => {
  it.each([
    ["listening", "polling", 100, "statusSuccess", "statusSuccess", "statusSuccess"],
    ["listening", "polling", null, "statusSuccess", "statusWarning", "statusWarning"],
    ["listening", "poll-failed", 100, "statusSuccess", "statusDanger", "statusWarning"],
    ["listen-failed", "polling", 100, "statusDanger", "statusSuccess", "statusWarning"],
    ["off", "disabled", 100, "statusDanger", "statusDanger", "statusDanger"],
    ["listen-failed", "vault-locked", null, "statusDanger", "statusDanger", "statusDanger"],
    ["off", "waiting-for-host", null, "statusDanger", "statusWarning", "statusWarning"],
    ["status-unavailable", "disabled", null, "statusWarning", "statusDanger", "statusWarning"],
    [null, "polling", 100, "statusWarning", "statusSuccess", "statusWarning"],
  ] as const)("classifies webhook %s and polling %s (last poll %s)", (webhookPhase, phase, lastPollAt, webhook, polling, summary) => {
    const status = {
      phase, lastPollAt, nextPollAt: null, assignments: [],
      ...(webhookPhase === null ? {} : { webhook: {
        phase: webhookPhase, lastDeliveryAt: null, lastResult: "signature", consecutiveFailures: 1,
      } }),
    };
    const health = marketHealth(status, false);
    expect([health.webhook.color, health.polling.color, health.summary.color]).toEqual([webhook, polling, summary]);
  });

  it("shows loading before the first status and an error when a cached success cannot be refreshed", () => {
    expect(marketHealth(undefined, false).summary).toEqual({ color: "statusWarning", label: "상태 확인 중" });
    const cached = {
      phase: "polling", lastPollAt: 100, nextPollAt: null, assignments: [],
      webhook: { phase: "listening", lastDeliveryAt: null, lastResult: null, consecutiveFailures: 0 },
    };
    const health = marketHealth(cached, true);
    expect(health.summary).toEqual({ color: "statusWarning", label: "상태 조회 실패" });
    expect(health.webhook.label).toBe("상태 조회 실패");
    expect(health.polling.label).toBe("상태 조회 실패");
  });
});
