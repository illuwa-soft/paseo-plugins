import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MarketScreen } from "./client/screen";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({ id: "market", title: "NEAR Market", Component: MarketScreen }),
    client.addSettingsScreen({ id: "worker", title: "NEAR Market", icon: "Store", Component: MarketScreen }),
    client.addCommandCenterItem({ id: "market", title: "NEAR Market", icon: "Store", context: "global", onSelect({ openScreen }) { openScreen({ screenId: "market" }); } }),
  ];
  return () => cleanups.forEach((cleanup) => cleanup());
}
