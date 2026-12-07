import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MarketScreen } from "./client/screen";
import { EconomicsSettings } from "./client/economics-settings";
import { MarketSettings } from "./client/settings";
import { MarketSidebarItem } from "./client/sidebar-item";
import { MARKET_SCREEN_ID, MARKET_TITLE } from "./client/status";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({ id: MARKET_SCREEN_ID, title: MARKET_TITLE, Component: MarketScreen }),
    client.addSidebarHeaderItem({ id: MARKET_SCREEN_ID, title: MARKET_TITLE, Component: MarketSidebarItem }),
    client.addSettingsScreen({ id: "worker", title: MARKET_TITLE, icon: "Store", Component: MarketSettings }),
    client.addSettingsScreen({ id: "economics", title: `${MARKET_TITLE} 단가`, icon: "Store", Component: EconomicsSettings }),
    client.addCommandCenterItem({ id: "market", title: MARKET_TITLE, icon: "Store", context: "global", onSelect({ openScreen }) { openScreen({ screenId: MARKET_SCREEN_ID }); } }),
  ];
  return () => cleanups.forEach((cleanup) => cleanup());
}
