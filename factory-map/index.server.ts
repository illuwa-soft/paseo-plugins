import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadPlanRpc } from "./shared/contracts";
import { loadPlan } from "./server/plan";

export default function contribute(server: PluginServerContext) {
  server.handle(loadPlanRpc, () => loadPlan());
  return () => {};
}
