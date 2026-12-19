import type { PluginButtonIconProps, PluginClientContext } from "@getpaseo/plugin/client";
import React from "react";
import { Dimensions } from "react-native";
import { createSubscriptionKeeper, type SubscriptionKeeper } from "./directory-subscription";
import {
  openRemoteEditor,
  RemoteEditorIcon,
  shouldDisplayEditorPill,
  type RenderedTarget,
} from "./pill";

type PaseoWorkspace = Awaited<
  ReturnType<PluginClientContext["paseo"]["workspaces"]["list"]>
>["entries"][number];

const WORKSPACE_PAGE_SIZE = 200;

type HeaderButton = {
  directory: string;
  remove: () => void;
};

/**
 * One icon-only header button per workspace on this daemon. It opens the
 * workspace directory, where the composer pill opens the agent's cwd.
 */
export function contributeHeaderButtons(client: PluginClientContext) {
  const workspaces = new Map<string, PaseoWorkspace>();
  const buttons = new Map<string, HeaderButton>();
  let visible = shouldDisplayEditorPill(Dimensions.get("screen"));
  let stopped = false;

  function remove(workspaceId: string) {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
  }

  function register(workspace: PaseoWorkspace) {
    if (stopped || !visible) return;
    const directory = workspace.workspaceDirectory;
    if (buttons.get(workspace.id)?.directory === directory) return;
    remove(workspace.id);

    const target: RenderedTarget = { hostName: null, mobile: false };
    const ButtonIcon = (props: PluginButtonIconProps) => (
      <RemoteEditorIcon {...props} target={target} />
    );
    const registration = client.addHeaderButton({
      id: "open-remote-editor",
      workspaceId: workspace.id,
      button: {
        title: "Open this workspace in the remote editor",
        icon: ButtonIcon,
        behavior: { kind: "action", onPress: () => openRemoteEditor(client, target, directory) },
      },
    });
    buttons.set(workspace.id, { directory, remove: () => registration.remove() });
  }

  function upsert(workspace: PaseoWorkspace) {
    if (workspace.archivingAt) {
      workspaces.delete(workspace.id);
      remove(workspace.id);
      return;
    }
    workspaces.set(workspace.id, workspace);
    register(workspace);
  }

  const dimensionsSubscription = Dimensions.addEventListener("change", ({ screen }) => {
    const nextVisible = shouldDisplayEditorPill(screen);
    if (nextVisible === visible) return;
    visible = nextVisible;
    if (visible) for (const workspace of workspaces.values()) register(workspace);
    else for (const workspaceId of [...buttons.keys()]) remove(workspaceId);
  });

  const unsubscribe = client.paseo.workspaces.subscribe((update) => {
    if (update.kind === "upsert") upsert(update.workspace);
    else {
      workspaces.delete(update.id);
      remove(update.id);
    }
  });

  const streams = createSubscriptionKeeper();
  void seedWorkspaces(client, upsert, streams);

  return () => {
    stopped = true;
    unsubscribe();
    streams.release();
    dimensionsSubscription.remove();
    workspaces.clear();
    for (const workspaceId of [...buttons.keys()]) remove(workspaceId);
  };
}

async function seedWorkspaces(
  client: PluginClientContext,
  register: (workspace: PaseoWorkspace) => void,
  streams: SubscriptionKeeper,
) {
  try {
    let cursor: string | undefined;
    do {
      const response = await client.paseo.workspaces.list({
        page: { limit: WORKSPACE_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        ...(cursor ? {} : { subscribe: {} }),
      });
      streams.keep(response);
      for (const workspace of response.entries) register(workspace);
      cursor = response.pageInfo.hasMore ? (response.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
  } catch (error) {
    console.error("[vscode-open-remote] could not list workspaces", error);
  }
}
