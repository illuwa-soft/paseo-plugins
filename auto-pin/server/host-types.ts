/**
 * Paseo's types, taken from the one package the host provides. Anything else
 * would break an npm install; see `server/host-imports.test.ts`.
 */
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];
export type JsonValue = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["setMetadata"]>[0][string];
export type TimelinePage = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>;
