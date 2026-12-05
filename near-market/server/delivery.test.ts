import { expect, it, vi } from "vitest";
import { deliverEvent, MAX_DELIVERIES } from "./delivery";
import type { State } from "./state";

it("keeps only the newest delivery ids within the cap", async () => {
  const state: State = { version: 1, account: "test", rows: {} };
  const open = vi.fn();
  for (let index = 0; index < MAX_DELIVERIES + 5; index += 1) {
    await deliverEvent({ state, save: async () => {}, now: index, pollingEnabled: true, open }, { id: `d-${index}`, event: "message.created", assignmentId: null });
  }
  expect(state.deliveries).toHaveLength(MAX_DELIVERIES);
  expect(state.deliveries?.[0]?.id).toBe("d-5");
  expect(await deliverEvent({ state, save: async () => {}, now: 0, pollingEnabled: true, open }, { id: `d-${MAX_DELIVERIES + 4}`, event: "message.created", assignmentId: null })).toEqual({ kind: "duplicate" });
  expect(open).not.toHaveBeenCalled();
});
