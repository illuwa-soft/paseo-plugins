import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { historyRpc, previewRpc } from "../shared/contracts";

export const SCREEN_ID = "cleanup";
/** The one display name: sidebar, screen header, settings tab. */
export const CLEANUP_TITLE = "Paseo 세션 정리";
export const PREVIEW_KEY = ["session-cleanup", "preview"] as const;
export const HISTORY_KEY = ["session-cleanup", "history"] as const;

/** The last plan the daemon holds (at most 15 minutes old). Shared by the screen and every badge. */
export function usePreview() {
  const preview = useRpc(previewRpc);
  return useQuery({
    queryKey: PREVIEW_KEY,
    queryFn: () => preview({ refresh: false }),
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  });
}

export function useHistory() {
  const history = useRpc(historyRpc);
  return useQuery({
    queryKey: HISTORY_KEY,
    queryFn: () => history({ limit: 20 }),
    refetchInterval: 60_000,
  });
}

export function formatHours(hours: number | null): string {
  if (hours === null) return "-";
  if (hours < 1) return `${Math.round(hours * 60)}분`;
  if (hours < 48) return `${hours.toFixed(1)}시간`;
  return `${(hours / 24).toFixed(1)}일`;
}

export function formatTime(iso: string | null): string {
  if (!iso) return "-";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
