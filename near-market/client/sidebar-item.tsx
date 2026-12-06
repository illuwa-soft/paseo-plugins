import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";

import { MARKET_SCREEN_ID, marketHealth, useMarketStatus } from "./status";

const MARKET_ICON = "Store";

export function MarketSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { data, isError } = useMarketStatus();
  const { summary } = marketHealth(data, isError);
  return (
    <SidebarRow
      icon={MARKET_ICON}
      active={currentScreen?.screenId === MARKET_SCREEN_ID}
      trailing={
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={`NEAR Market 상태: ${summary.label}`}
          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors[summary.color] }}
        />
      }
      onPress={() => openScreen({ screenId: MARKET_SCREEN_ID })}
    />
  );
}
