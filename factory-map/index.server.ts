import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadPlanRpc, loadTriggersRpc } from "./shared/contracts";
import { loadPlan } from "./server/plan";
import { loadTriggers } from "./server/triggers";

export default function contribute(server: PluginServerContext) {
  server.handle(loadPlanRpc, () => loadPlan());
  server.handle(loadTriggersRpc, () => loadTriggers());
  return () => {};
}
