import { type PluginSidebarItemProps, useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { statusRpc } from "../shared/contracts";
import { currentPreset, PRESET_TITLE, SCREEN_ID, STATUS_KEY } from "./model";

const STALE_MS = 10 * 60 * 1000;

export function PresetSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const load = useRpc(statusRpc);
  const { data } = useQuery({ queryKey: STATUS_KEY, queryFn: () => load({}), staleTime: STALE_MS });
  const current = currentPreset(data);
  return (
    <SidebarRow
      icon="ArrowLeftRight"
      label={current === null ? PRESET_TITLE : `${PRESET_TITLE} · ${current}`}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}
