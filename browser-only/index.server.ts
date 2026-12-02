import type { PluginServerContext } from "@getpaseo/plugin/server";
import { baseProvider } from "./server/providers";
import { applyBrowserPolicy } from "./server/policy";

export default function contribute(server: PluginServerContext) {
  server.before("agent.session_open", ({ request }) => applyBrowserPolicy(request, baseProvider));
  return () => {};
}
