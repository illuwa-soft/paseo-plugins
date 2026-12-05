import type { PluginServerContext } from "@getpaseo/plugin/server";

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
