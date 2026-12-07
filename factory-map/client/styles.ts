import type { PluginTheme } from "@getpaseo/plugin";
import type { EntryStatus } from "../shared/contracts";

/** Shared by both tabs, so the two read as one screen. */
export function makeStyles(theme: PluginTheme, compact: boolean) {
  const status: Record<EntryStatus, string> = {
    ok: theme.colors.statusSuccess,
    drift: theme.colors.statusWarning,
    missing: theme.colors.statusDanger,
    "not-link": theme.colors.statusDanger,
  };
  return {
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    body: { padding: compact ? 12 : 24, gap: 16 },
    title: { color: theme.colors.foreground, fontSize: compact ? 18 : 22, fontWeight: "600" as const },
    section: { color: theme.colors.foreground, fontSize: 17, fontWeight: "700" as const },
    heading: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
    text: { color: theme.colors.foreground, fontSize: 13 },
    muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
    danger: { color: theme.colors.statusDanger, fontSize: 13 },
    mono: { color: theme.colors.foreground, fontSize: 12, fontFamily: "monospace" },
    row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
    card: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: compact ? 10 : 14,
      gap: 8,
    },
    tableRow: {
      flexDirection: compact ? ("column" as const) : ("row" as const),
      gap: compact ? 2 : 12,
      paddingVertical: 6,
      borderTopColor: theme.colors.border,
      borderTopWidth: 1,
    },
    cell: (flex: number) => (compact ? {} : { flex, minWidth: 0 }),
    status: (value: EntryStatus) => ({ color: status[value], fontSize: 13, fontWeight: "600" as const }),
    chip: (value: EntryStatus) => ({
      backgroundColor: theme.colors.surface2,
      borderColor: status[value],
      borderWidth: 1,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 3,
    }),
    warning: { color: theme.colors.statusWarning, fontSize: 13, fontWeight: "600" as const },
    success: { color: theme.colors.statusSuccess, fontSize: 13 },
    tab: (active: boolean) => ({
      backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 6,
      paddingHorizontal: 12,
      paddingVertical: 6,
    }),
    tabText: (active: boolean) => ({
      color: active ? theme.colors.accentForeground : theme.colors.foreground,
      fontSize: 13,
      fontWeight: "600" as const,
    }),
    driftCell: {
      borderLeftColor: theme.colors.statusWarning,
      borderLeftWidth: 3,
      paddingLeft: 6,
    },
    button: {
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 6,
      paddingHorizontal: 12,
      paddingVertical: 6,
    },
  };
}

export type Styles = ReturnType<typeof makeStyles>;

/** What the screen hands each tab's panel. */
export type PanelProps = { theme: PluginTheme; compact: boolean };
