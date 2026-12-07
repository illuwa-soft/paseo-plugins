import { describe, expect, it } from "vitest";
import { economicsSchema, jobInputs, type JobInputs } from "../shared/economics";
import { CONTAINER_UNITS_HINT, GATE_TITLES, JUDGMENT_CHOICES, economicsDraft, economicsPayload, emptyCost, jobDraft, jobPayload, myselfDraft, myselfPayload, saveMessage } from "./inputs-form";

const NOW = "2026-12-07T01:00:00.000Z";

describe("job inputs form", () => {
  it("starts empty with no A, never seeding it from the budget", () => {
    const draft = jobDraft(undefined);
    expect(draft.amount).toBe("");
    expect(jobPayload(draft, undefined, NOW)).toEqual({ ok: true, value: expect.objectContaining({ amount: null, amountSource: null, judgments: [] }) });
  });
  it("refuses a malformed amount and cost instead of rounding, with Korean reasons", () => {
    const draft = { ...jobDraft(undefined), amount: "50.1234567", amountSource: "proposed" as const, costs: [{ ...emptyCost(0), low: "5e1", base: "-1", high: "1" }] };
    expect(jobPayload(draft, undefined, NOW)).toEqual({ ok: false, errors: [
      "제안 예정액 A: 소수는 6자리까지입니다(반올림하지 않음)", "비용 1(cost-1) low: 지수 표기는 쓸 수 없습니다", "비용 1(cost-1) base: 음수는 쓸 수 없습니다",
    ] });
    expect(jobPayload({ ...jobDraft(undefined), amount: "50" }, undefined, NOW)).toEqual({ ok: false, errors: ["금액 출처: 제안 예정액 또는 기존 입찰액을 고르세요"] });
    const inverted = { ...jobDraft(undefined), costs: [{ ...emptyCost(0), low: "3", base: "2", high: "4" }] };
    expect(jobPayload(inverted, undefined, NOW)).toMatchObject({ ok: false, errors: ["costs.0.low: low는 base 이하여야 합니다"] });
  });
  it("appends a manual judgment only for a changed gate and keeps the earlier ones", () => {
    const stored: JobInputs = jobInputs.parse({ amount: "50", amountSource: "proposed", updatedAt: "t0",
      judgments: [{ gateId: "lane", choice: "one_off", source: "router", confidence: 0.8, reason: "r", evidenceHash: "h", at: "t0" }] });
    const draft = jobDraft(stored);
    expect(draft.choices.lane).toBe("one_off");
    const unchanged = jobPayload(draft, stored, NOW);
    expect(unchanged.ok && unchanged.value.judgments).toHaveLength(1);
    const changed = jobPayload({ ...draft, choices: { ...draft.choices, lane: "operated", followup: "strong" } }, stored, NOW);
    expect(changed.ok && changed.value.judgments.map(({ gateId, choice, source, at }) => [gateId, choice, source, at])).toEqual([
      ["lane", "one_off", "router", "t0"], ["lane", "operated", "manual", NOW], ["followup", "strong", "manual", NOW],
    ]);
  });
  it("offers a schedule judgment for the delivery deadline and selection window and appends it like the others", () => {
    expect(GATE_TITLES.schedule).toBe("납품 기한·선정 기간");
    expect(JUDGMENT_CHOICES.schedule).toEqual([
      { value: "pass", label: "기한 안 납품 가능" }, { value: "hold", label: "기한·선정 기간 확인 필요" }, { value: "exclude", label: "기한 경과·납품 불가" },
    ]);
    const draft = jobDraft(undefined);
    expect(draft.choices.schedule).toBe("");
    const saved = jobPayload({ ...draft, choices: { ...draft.choices, schedule: "exclude" } }, undefined, NOW);
    expect(saved.ok && saved.value.judgments.map(({ gateId, choice, source }) => [gateId, choice, source])).toEqual([["schedule", "exclude", "manual"]]);
  });
  it("records competition and buyer evidence only with a source", () => {
    const draft = { ...jobDraft(undefined), competitionCount: "2", buyerCompleted: "3" };
    expect(jobPayload(draft, undefined, NOW)).toEqual({ ok: false, errors: ["경쟁 근거: 출처를 적어 주세요", "구매 이력: 출처를 적어 주세요"] });
    const saved = jobPayload({ ...draft, competitionSource: "보드 입찰 목록", buyerSource: "구매자 프로필" }, undefined, NOW);
    expect(saved.ok && [saved.value.competition, saved.value.buyerHistory]).toEqual([
      { count: 2, observedAt: NOW, source: "보드 입찰 목록" }, { completed: 3, paid: null, openDisputes: null, source: "구매자 프로필", checkedAt: NOW },
    ]);
    expect(jobPayload({ ...jobDraft(undefined), competitionCount: "1.5", competitionSource: "s" }, undefined, NOW))
      .toEqual({ ok: false, errors: ["유효 경쟁 입찰 수: 0 이상의 정수여야 합니다"] });
  });
});

describe("Myself form", () => {
  it("requires hours on each commitment and carries the completeness confirmation as entered", () => {
    expect(myselfDraft(null)).toEqual({ commitments: [], complete: false });
    expect(myselfPayload({ commitments: [{ id: "m1", label: "기존 약정", hours: "", containerUnits: "" }], complete: true }))
      .toEqual({ ok: false, errors: ["약정 1(기존 약정) 남은 시간: 값이 비어 있습니다"] });
    expect(myselfPayload({ commitments: [{ id: "m1", label: "", hours: "2.50", containerUnits: "" }], complete: true }))
      .toEqual({ ok: true, value: { commitments: [{ id: "m1", label: "", hours: "2.5", containerUnits: null }], complete: true } });
  });
  it("keeps an explicit 0 container usage apart from an empty one and says the empty one holds capacity", () => {
    expect(CONTAINER_UNITS_HINT).toBe("사용하지 않으면 0을 입력합니다. 비워 두면 미확인으로 보고 용량 판정을 보류합니다");
    const saved = myselfPayload({ commitments: [{ id: "m1", label: "", hours: "1", containerUnits: "0" }, { id: "m2", label: "", hours: "1", containerUnits: "" }], complete: true });
    expect(saved.ok && saved.value.commitments.map(({ containerUnits }) => containerUnits)).toEqual(["0", null]);
    expect(myselfDraft({ commitments: [{ id: "m1", label: "", hours: "1", containerUnits: "0" }], complete: true, confirmedAt: null, updatedAt: "t" }).commitments[0]?.containerUnits).toBe("0");
  });
});

describe("rate settings form", () => {
  it("round-trips the settings and refuses bad prices and duplicate ids", () => {
    const values = economicsSchema.parse({ hourlyRate: "5", costTableVersion: "ops-1", rates: [{ id: "tok", kind: "token", price: "0.000003" }] });
    expect(economicsPayload(economicsDraft(values))).toEqual({ ok: true, value: values });
    expect(economicsPayload(economicsDraft(economicsSchema.parse({})))).toEqual({ ok: true, value: economicsSchema.parse({}) });
    const draft = economicsDraft(values);
    expect(economicsPayload({ ...draft, hourlyRate: "1e2", rates: [...draft.rates, { ...draft.rates[0]!, price: "0.0000001" }] })).toEqual({ ok: false, errors: [
      "시간단가: 지수 표기는 쓸 수 없습니다", "단가 2(tok): 소수는 6자리까지입니다(반올림하지 않음)", "단가 id가 중복됩니다",
    ] });
  });
  it("states save results in Korean and never overwrites on conflict", () => {
    expect(saveMessage({ status: "saved", revision: 3 })).toEqual({ ok: true, text: "입력 revision 3 저장. 이전 revision은 그대로 보존됩니다." });
    expect(saveMessage({ status: "conflict", revision: 4 }).ok).toBe(false);
    expect(saveMessage({ status: "unknown-profile" }).text).toBe("연결되지 않은 handle입니다.");
  });
});
