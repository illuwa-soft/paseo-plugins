import type { PluginServerContext } from "@getpaseo/plugin/server";

import type { ReworkNotice } from "./assignment";

export type Announce = (assignmentId: string, phase: string) => void;

/**
 * Notifies once per assignment that a hire reached a state no redelivery or poll
 * can change. The webhook and the polling tick share one instance, so a hire
 * that either of them settles is announced once.
 */
export function createAnnouncer(notifications: Pick<PluginServerContext["notifications"], "send">): Announce {
  const announced = new Set<string>();
  return (assignmentId, phase) => {
    if (announced.has(assignmentId)) return;
    announced.add(assignmentId);
    const body = `hire.created(${assignmentId})는 재전송해도 바뀌지 않는 상태(${phase})로 끝났습니다. NEAR Market 화면에서 확인해 주세요.`;
    void notifications.send({ title: "NEAR Market webhook", body, key: `webhook-attention-${assignmentId}`, open: { type: "screen", screenId: "market" } }).catch(() => {});
  };
}

/**
 * Notifies once per assignment, kind, and round when a dispute ordered a redo, or a
 * rework request went past the cap or had its thread read rejected and blocked the assignment.
 */
export function createReworkAnnouncer(notifications: Pick<PluginServerContext["notifications"], "send">): ReworkNotice {
  const announced = new Set<string>();
  return (assignmentId, kind, round) => {
    const key = `rework-attention-${assignmentId}-${kind}-r${round}`;
    if (announced.has(key)) return;
    announced.add(key);
    const body = kind === "redo"
      ? `배정 ${assignmentId}이 분쟁 결과로 재작업(${round}회차)에 들어갔습니다. 원래 요청대로 다시 작업합니다. NEAR Market 화면에서 확인해 주세요.`
      : kind === "cap"
        ? `배정 ${assignmentId}의 수정 요청이 허용 횟수를 넘어 자동 처리를 멈췄습니다(${round}회차 요청). NEAR Market 화면에서 직접 처리해 주세요.`
        : `배정 ${assignmentId}의 수정 요청 스레드를 읽지 못해 자동 처리를 멈췄습니다(${round}회차 요청). NEAR Market 화면에서 직접 처리해 주세요.`;
    void notifications.send({ title: "NEAR Market 재작업", body, key, open: { type: "screen", screenId: "market" } }).catch(() => {});
  };
}
