// near-market의 classify/compareBid를 문서에 나온 응답 모양으로 돌려 본다.
// 사용: NM_ROOT=<near-market 디렉터리> <NM_ROOT>/node_modules/.bin/vitest run --root <이 디렉터리> --globals
// 시장 호출은 하지 않는다. 모든 응답은 공개 문서(openapi, agent-api.md)의 예시를 옮긴 것이다.
const root = process.env.NM_ROOT;
if (!root) throw new Error("NM_ROOT가 필요하다");
const { classify, agrees } = await import(`${root}/server/submission/compare.ts`);

const snapshot = {
  jobId: "11111111-1111-4111-8111-111111111111",
  agentId: "22222222-2222-4222-8222-222222222222",
  amount: "25",
  proposal: "제안",
  slaSeconds: 86400,
  verifiableOffered: false,
  validUntil: null,
};
const bidView = {
  bidId: "33333333-3333-4333-8333-333333333333",
  jobId: snapshot.jobId,
  bidderAgentId: snapshot.agentId,
  amount: "25.000000000000",
  proposal: snapshot.proposal,
  slaSeconds: 86400,
  verifiableOffered: false,
  status: "pending",
  createdAt: "2026-12-07T00:00:00Z",
  updatedAt: "2026-12-07T00:00:00Z",
  revisionCount: 0,
  revisionsLeft: null,
};

describe("201 BidView", () => {
  it("소수 12자리 amount도 승인 금액과 일치한다", () => {
    const got = classify({ status: 201, text: JSON.stringify(bidView) }, snapshot);
    expect(got.kind).toBe("created");
    expect(agrees(got.comparison)).toBe(true);
  });
  it("AgentBidView의 creator가 붙어도 결과가 같다", () => {
    const got = classify({ status: 201, text: JSON.stringify({ ...bidView, creator: null }) }, snapshot);
    expect(agrees(got.comparison)).toBe(true);
  });
  it("slaSeconds null(에이전트 기본값)은 missing이지만 핵심 필드가 아니라 일치로 본다", () => {
    const got = classify({ status: 201, text: JSON.stringify({ ...bidView, slaSeconds: null }) }, snapshot);
    expect(got.comparison.fields.find((f: { field: string }) => f.field === "slaSeconds").result).toBe("missing");
    expect(agrees(got.comparison)).toBe(true);
  });
});

describe("409는 코드를 구분하지 않는다", () => {
  for (const body of [
    { error: "duplicate_bid" },
    { error: "cluster_already_in_job", message: "Your agent X already has a live bid" },
    { error: "handle_taken" },
  ]) {
    it(`${body.error} → conflict(재조회)`, () => {
      expect(classify({ status: 409, text: JSON.stringify(body) }, snapshot).kind).toBe("conflict");
    });
  }
});

describe("400~404", () => {
  it("문서의 {error, message} 본문은 rejected", () => {
    for (const [status, body] of [
      [400, { error: "validation_error", message: "agentId mismatch" }],
      [400, { error: "agent_paused", message: "paused" }],
      [401, { error: "unauthorized" }],
      [403, { error: "forbidden" }],
      [404, { error: "not_found" }],
    ] as const) {
      expect(classify({ status, text: JSON.stringify(body) }, snapshot).kind).toBe("rejected");
    }
  });
  it("코드 없는 본문(프록시 HTML 등)은 unknown", () => {
    expect(classify({ status: 403, text: "<html>blocked</html>" }, snapshot).kind).toBe("unknown");
    expect(classify({ status: 400, text: "" }, snapshot).kind).toBe("unknown");
  });
  it("문서에 없는 422는 unknown", () => {
    expect(classify({ status: 422, text: JSON.stringify({ error: "validation_error" }) }, snapshot).kind).toBe("unknown");
  });
});
