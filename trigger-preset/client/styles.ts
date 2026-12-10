import type { PluginTheme } from "@getpaseo/plugin";

export function makeStyles(theme: PluginTheme, compact: boolean) {
  const { colors } = theme;
  const button = {
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
    alignSelf: "flex-start" as const,
  };
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    body: { padding: compact ? 12 : 24, gap: 16 },
    title: { color: colors.foreground, fontSize: compact ? 18 : 22, fontWeight: "600" as const },
    heading: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const },
    text: { color: colors.foreground, fontSize: 13 },
    muted: { color: colors.foregroundMuted, fontSize: 12 },
    mono: { color: colors.foreground, fontSize: 12, fontFamily: "monospace" },
    danger: { color: colors.statusDanger, fontSize: 13 },
    warning: { color: colors.statusWarning, fontSize: 13 },
    success: { color: colors.statusSuccess, fontSize: 13, fontWeight: "600" as const, paddingVertical: 7 },
    row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, alignItems: "center" as const },
    cards: { flexDirection: compact ? ("column" as const) : ("row" as const), gap: 12 },
    card: {
      backgroundColor: colors.surface1,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: compact ? 10 : 14,
      gap: 8,
    },
    presetCard: compact ? {} : { flex: 1, minWidth: 0 },
    activeCard: { borderColor: colors.statusSuccess },
    group: { gap: 6 },
    item: { gap: 2 },
    button: { ...button, backgroundColor: colors.surface2, borderColor: colors.border },
    primary: { ...button, backgroundColor: colors.accent, borderColor: colors.accent },
    primaryText: { color: colors.accentForeground, fontSize: 13, fontWeight: "600" as const },
    disabled: { opacity: 0.5 },
  };
}

export type Styles = ReturnType<typeof makeStyles>;
