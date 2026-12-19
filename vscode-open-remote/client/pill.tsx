import {
  openExternalUrl,
  type PluginButtonIconProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import React, { useEffect } from "react";
import { Dimensions, Platform } from "react-native";
import { getEditorSettings } from "../shared/settings";
import { isMobileBrowser, isMobileLayout, remoteEditorUrl } from "../shared/url";
import { createSubscriptionKeeper, type SubscriptionKeeper } from "./directory-subscription";

// The client bundle may not import @getpaseo/client, even for types, so the
// agent shape is read from the SDK surface the plugin already receives.
type PaseoAgent = Awaited<
  ReturnType<PluginClientContext["paseo"]["agents"]["list"]>
>["entries"][number]["agent"];

const AGENT_PAGE_SIZE = 200;
const TABLET_MIN_SHORTEST_SIDE = 600;

function isMobileRuntime(): boolean {
  if (Platform.OS === "ios" || Platform.OS === "android") return true;
  return Platform.OS === "web" && isMobileBrowser();
}

export function shouldDisplayEditorPill(screen: { width: number; height: number }): boolean {
  if (!isMobileRuntime()) return true;
  return Math.min(screen.width, screen.height) >= TABLET_MIN_SHORTEST_SIDE;
}

export type RenderedTarget = {
  hostName: string | null;
  mobile: boolean;
};

/**
 * Paseo renders the pill chrome and its label; the plugin only supplies the
 * icon. The headless client entrypoint does not receive host or layout
 * metadata, so this icon keeps the latest values for the press callback.
 */
export function RemoteEditorIcon({
  host,
  layout,
  size,
  color,
  target,
}: PluginButtonIconProps & { target: RenderedTarget }) {
  useEffect(() => {
    target.hostName = host.label;
    target.mobile = isMobileLayout(layout);
    return () => {
      if (target.hostName === host.label) target.hostName = null;
    };
  }, [host.label, layout, target]);

  return <Icon name="SquareCode" size={size} color={color} />;
}

/** Opens `directory` on the host `target` last rendered for, in the configured editor. */
export async function openRemoteEditor(
  client: PluginClientContext,
  target: RenderedTarget,
  directory: string,
): Promise<void> {
  // Read the target before awaiting: Paseo swaps the icon for a spinner while
  // the press is pending, and the icon's cleanup clears target.hostName.
  const { hostName, mobile } = target;
  if (!hostName) throw new Error("The Paseo host name is not available yet.");
  const settings = await client.rpc(getEditorSettings, {});
  // Paseo's opener hands custom schemes such as vscode:// to the operating
  // system after the user consents.
  await openExternalUrl(remoteEditorUrl({ settings, hostName, directory, mobile }));
}

type AgentPill = {
  workspaceId: string;
  cwd: string;
  updatedAt: string;
  remove: () => void;
};

/**
 * One pill per non-archived agent on the daemon where this plugin is installed.
 * Install the plugin on remote Paseo hosts; each installation is scoped to its
 * own host, so it cannot add pills to agents on any other daemon.
 */
export function contributeClient(client: PluginClientContext) {
  const agents = new Map<string, PaseoAgent>();
  const pills = new Map<string, AgentPill>();
  let pillsVisible = shouldDisplayEditorPill(Dimensions.get("screen"));
  let stopped = false;

  function remove(agentId: string) {
    const current = pills.get(agentId);
    if (!current) return;
    current.remove();
    pills.delete(agentId);
  }

  function registerPill(agent: PaseoAgent) {
    if (stopped || !pillsVisible || !agent.workspaceId) return;
    const previous = pills.get(agent.id);
    if (
      previous &&
      previous.workspaceId === agent.workspaceId &&
      previous.cwd === agent.cwd
    ) {
      previous.updatedAt = agent.updatedAt;
      return;
    }
    remove(agent.id);

    const target: RenderedTarget = { hostName: null, mobile: false };
    const PillIcon = (props: PluginButtonIconProps) => (
      <RemoteEditorIcon {...props} target={target} />
    );
    const { id: agentId, workspaceId, cwd } = agent;
    const registration = client.addComposerPill({
      id: "open-remote-editor",
      workspaceId,
      agentId,
      button: {
        title: "Open this agent directory in the remote editor",
        icon: PillIcon,
        label: "Editor",
        behavior: {
          kind: "action",
          onPress: () => openRemoteEditor(client, target, cwd),
        },
      },
    });
    pills.set(agent.id, {
      workspaceId,
      cwd,
      updatedAt: agent.updatedAt,
      remove: () => registration.remove(),
    });
  }

  function upsert(agent: PaseoAgent) {
    const previous = agents.get(agent.id);
    if (previous && previous.updatedAt > agent.updatedAt) return;
    if (!agent.workspaceId || agent.archivedAt) {
      agents.delete(agent.id);
      remove(agent.id);
      return;
    }
    agents.set(agent.id, agent);
    if (pillsVisible) registerPill(agent);
    else remove(agent.id);
  }

  const dimensionsSubscription = Dimensions.addEventListener("change", ({ screen }) => {
    const nextVisible = shouldDisplayEditorPill(screen);
    if (nextVisible === pillsVisible) return;
    pillsVisible = nextVisible;
    if (pillsVisible) {
      for (const agent of agents.values()) registerPill(agent);
    } else {
      for (const agentId of [...pills.keys()]) remove(agentId);
    }
  });

  const unsubscribe = client.paseo.agents.subscribe((update) => {
    if (update.kind === "remove") {
      agents.delete(update.agentId);
      remove(update.agentId);
    } else {
      upsert(update.agent);
    }
  });

  const streams = createSubscriptionKeeper();
  void seedAgents(client, upsert, streams);

  return () => {
    stopped = true;
    unsubscribe();
    streams.release();
    dimensionsSubscription.remove();
    agents.clear();
    for (const agentId of [...pills.keys()]) remove(agentId);
  };
}

async function seedAgents(
  client: PluginClientContext,
  register: (agent: PaseoAgent) => void,
  streams: SubscriptionKeeper,
) {
  try {
    let cursor: string | undefined;
    do {
      const response = await client.paseo.agents.list({
        filter: { includeArchived: false },
        page: { limit: AGENT_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        ...(cursor ? {} : { subscribe: {} }),
      });
      streams.keep(response);
      for (const { agent } of response.entries) register(agent);
      cursor = response.pageInfo.hasMore ? (response.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
  } catch (error) {
    console.error("[vscode-open-remote] could not list agents", error);
  }
}
