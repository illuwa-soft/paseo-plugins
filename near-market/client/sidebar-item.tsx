import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";

import { MARKET_SCREEN_ID, needsAttention, phaseLabel, useMarketStatus } from "./status";

const MARKET_ICON = "Store";

/**
 * The NEAR Market row in the sidebar header. A press opens the market screen;
 * the trailing badge is the worker's current phase, and it is absent until the
 * first status answer arrives.
 */
export function MarketSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const status = useMarketStatus();
  const phase = status.data?.phase ?? null;
  const warn = phase !== null && needsAttention(phase);

  const styles = useMemo(
    () => ({
      badge: {
        maxWidth: 110,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 9,
        alignItems: "center" as const,
        backgroundColor: theme.colors.surface2,
      },
      badgeText: { color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" as const },
      warnText: { color: theme.colors.statusWarning },
    }),
    [theme],
  );

  return (
    <SidebarRow
      icon={MARKET_ICON}
      active={currentScreen?.screenId === MARKET_SCREEN_ID}
      trailing={
        phase === null ? undefined : (
          <View style={styles.badge} accessibilityLabel={`NEAR Market 상태: ${phaseLabel(phase)}`}>
            <Text style={[styles.badgeText, warn ? styles.warnText : null]} numberOfLines={1}>
              {phaseLabel(phase)}
            </Text>
          </View>
        )
      }
      onPress={() => openScreen({ screenId: MARKET_SCREEN_ID })}
    />
  );
}
