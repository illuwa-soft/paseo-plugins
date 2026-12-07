import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isValidElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { InstallPlan, PlanResult } from "../shared/contracts";
import { groupByOwner, planSections, shortPath, statusCounts } from "./model";
import { FactoryMapScreen, InstallPlanPanel, TABS } from "./screen";

const mocks = vi.hoisted(() => ({ data: undefined as PlanResult | undefined, error: null as unknown }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => vi.fn() }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: mocks.data, error: mocks.error, isFetching: false, refetch: vi.fn() }),
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: <T,>(initial: T) => [initial, vi.fn()],
}));

const PLAN: InstallPlan = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../server/fixtures/install-plan-v1.json"), "utf8"),
);
const RAN_AT = "2026-12-07T03:04:05.000Z";

type Props = { children?: unknown; accessibilityLabel?: string };
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function render(result: PlanResult | undefined, compact = false, error: unknown = null) {
  mocks.data = result;
  mocks.error = error;
  const tree = elements(InstallPlanPanel({ theme: { colors: {} } as PluginScreenProps["theme"], compact }));
  const texts = tree
    .filter((element) => element.type === "Text")
    .map((element) => [element.props.children].flat().join(""));
  const rows = tree.flatMap((element) => (element.props.accessibilityLabel ? [element.props.accessibilityLabel] : []));
  return { texts, rows };
}

describe("factory map screen", () => {
  it("shows the counts by status, source.head and the run time above the table", () => {
    const { texts } = render({ status: "ok", ranAt: RAN_AT, plan: PLAN });
    const counts = texts.filter((text) => /^(drift|missing|not-link|ok) \d+$/.test(text));
    expect(counts).toEqual(["drift 3", "missing 1", "not-link 1", "ok 5"]);
    expect(texts).toContain("전체 10");
    expect(texts).toContain("source.head 0123456 · ~/.local/share/paseo-host/agents");
    expect(texts.some((text) => text.startsWith("실행 시각 2026-12-07 "))).toBe(true);
    expect(texts.indexOf("drift 3")).toBeLessThan(texts.indexOf("확인 필요 5"));
  });

  it("puts every row that is not ok above every ok row, each half grouped by owner", () => {
    const { texts, rows } = render({ status: "ok", ranAt: RAN_AT, plan: PLAN });
    expect(texts.filter((text) => / · \d+개$|^(확인 필요|정상) \d+$/.test(text))).toEqual([
      "확인 필요 5",
      "install.py · 3개",
      "hooks-runbook · 2개",
      "정상 5",
      "agents.py · 2개",
      "install.py · 2개",
      "hooks-runbook · 1개",
    ]);
    expect(rows).toEqual([
      "/home/user/.local/bin/codex-agent, drift",
      "/home/user/.local/state/paseo-host/codex/config.toml, drift",
      "/home/user/.codex/hooks/code_review_guard.py, not-link",
      "/home/user/.claude/hooks/split-gated-commands.sh, drift",
      "/home/user/.agents/hooks/auto_session_preamble_guard.py, missing",
      "/home/user/.claude/agents/implement.md, ok",
      "/home/user/.codex/AGENTS.md, ok",
      "/home/user/.local/share/paseo-host/factory/retro.md, ok",
      "/home/user/.paseo/config.json, ok",
      "/home/user/.agents/hooks/new_issue_hitl_guard.py, ok",
    ]);
  });

  it("leaves out a half with no rows", () => {
    const allOk = PLAN.entries.map((entry) => ({ ...entry, status: "ok" as const }));
    expect(planSections(allOk).map((section) => section.id)).toEqual(["ok"]);
    expect(planSections(PLAN.entries.filter((entry) => entry.status !== "ok")).map((section) => section.id)).toEqual(["problems"]);
  });

  it("draws path, expected, actual and status for every row, text entries without targets", () => {
    const { texts } = render({ status: "ok", ranAt: RAN_AT, plan: PLAN });
    expect(texts.filter((text) => ["path", "expected", "actual", "status"].includes(text))).toHaveLength(20);
    const drift = texts.indexOf("~/.local/bin/codex-agent");
    expect(texts.slice(drift, drift + 5)).toEqual([
      "~/.local/bin/codex-agent",
      "link",
      "~/.local/share/paseo-host/agents/harness/bin/codex-agent",
      "~/src/paseo-host/harness/bin/codex-agent",
      "drift",
    ]);
    const text = texts.indexOf("~/.paseo/config.json");
    expect(texts.slice(text, text + 5)).toEqual(["~/.paseo/config.json", "text (내용 비교)", "-", "-", "ok"]);
  });

  it("labels expected and actual inline on a compact layout instead of a header row", () => {
    const { texts } = render({ status: "ok", ranAt: RAN_AT, plan: PLAN }, true);
    expect(texts).not.toContain("expected");
    expect(texts).toContain("기대 ~/.local/share/paseo-host/agents/harness/bin/codex-agent");
    expect(texts).toContain("실제 ~/src/paseo-host/harness/bin/codex-agent");
  });

  it("shows a schema mismatch as an error with its message and no table", () => {
    const { texts, rows } = render({
      status: "error",
      ranAt: RAN_AT,
      kind: "schema",
      message: 'schema 불일치: "install-plan/v2" (기대값 "install-plan/v1")',
    });
    expect(texts).toContain("install-plan/v1 형식이 아닙니다");
    expect(texts).toContain('schema 불일치: "install-plan/v2" (기대값 "install-plan/v1")');
    expect(rows).toEqual([]);
  });

  it("shows a failed script with stderr as printed", () => {
    const { texts } = render({
      status: "error",
      ranAt: RAN_AT,
      kind: "exit",
      message: "install_plan.py exit 1\nValueError: boom",
    });
    expect(texts).toContain("install_plan.py가 실패했습니다");
    expect(texts).toContain("install_plan.py exit 1\nValueError: boom");
  });

  it("shows a failed RPC and a pending load", () => {
    expect(render(undefined, false, new Error("socket closed")).texts).toContain("RPC 오류: Error: socket closed");
    expect(render(undefined).texts).toContain("불러오는 중…");
  });
});

describe("tabs", () => {
  it("opens on the install links and offers the Hub triggers as a second tab", () => {
    const tree = elements(
      FactoryMapScreen({
        host: { id: "host", label: "Host" },
        theme: { colors: {} } as PluginScreenProps["theme"],
        layout: { compact: false, platform: "web" },
        params: {},
      } as PluginScreenProps),
    );
    const texts = tree.filter((element) => element.type === "Text").map((element) => [element.props.children].flat().join(""));
    expect(texts).toEqual(["팩토리 지도", ...TABS.map((tab) => tab.label)]);
    expect(TABS.map((tab) => tab.label)).toEqual(["설치 링크", "Hub 트리거"]);
    expect(tree.some((element) => element.type === InstallPlanPanel)).toBe(true);
  });
});

describe("model", () => {
  it("counts every status, zero included", () => {
    expect(statusCounts(PLAN.entries.filter((entry) => entry.status === "ok"))).toEqual([
      { status: "drift", count: 0 },
      { status: "missing", count: 0 },
      { status: "not-link", count: 0 },
      { status: "ok", count: 5 },
    ]);
  });

  it("keeps the plan's order among owners and among equal statuses, problems first inside an owner", () => {
    const allOk = PLAN.entries.map((entry) => ({ ...entry, status: "ok" as const }));
    expect(groupByOwner(allOk).map((group) => group.owner)).toEqual(["agents.py", "install.py", "hooks-runbook"]);
    expect(groupByOwner(PLAN.entries)[2]?.entries.map((entry) => entry.status)).toEqual(["drift", "missing", "ok"]);
    expect(groupByOwner(allOk)[1]?.entries.map((entry) => entry.path)).toEqual(
      PLAN.entries.filter((entry) => entry.owner === "install.py").map((entry) => entry.path),
    );
  });

  it("shortens only a home prefix", () => {
    expect(shortPath("/Users/someone/.codex/AGENTS.md")).toBe("~/.codex/AGENTS.md");
    expect(shortPath("/home/someone")).toBe("~");
    expect(shortPath("/opt/Users/x/file")).toBe("/opt/Users/x/file");
    expect(shortPath(null)).toBe("-");
  });
});
