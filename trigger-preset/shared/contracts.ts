import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** The one Hub this plugin reads and deploys to. */
export const HUB_ORIGIN = "https://paseo-hub.illuwa.click";

/** In the order the screen shows them; `trigger-presets.yml` decides what each one means. */
export const PRESETS = ["claude", "glm", "normal"] as const;
export const presetSchema = z.enum(PRESETS);
export type Preset = z.infer<typeof presetSchema>;

const failureSchema = z.object({ status: z.literal("error"), message: z.string() });

/** One managed trigger's `run.agent`, as `provider · model · thinking · mode`. */
export const triggerSchema = z.object({ role: z.enum(["owner", "review"]), name: z.string(), agent: z.string() });

export const statusSchema = z.object({
  /** Presets every managed trigger matches; empty when the Hub runs a mix of its own. */
  matches: z.array(z.string()),
  triggers: z.array(triggerSchema),
  unmanaged: z.array(z.string()),
});
export type HubStatus = z.infer<typeof statusSchema>;

const statusResultSchema = z.discriminatedUnion("status", [
  statusSchema.extend({ status: z.literal("ok") }),
  failureSchema,
]);
export type StatusResult = z.infer<typeof statusResultSchema>;

export const changeSchema = z.object({ name: z.string(), before: z.string(), after: z.string() });
export type Change = z.infer<typeof changeSchema>;

const previewResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    /** Names the exact Hub state previewed; a switch is refused when the Hub no longer has it. */
    fingerprint: z.string(),
    changes: z.array(changeSchema),
  }),
  failureSchema,
]);
export type PreviewResult = z.infer<typeof previewResultSchema>;

const switchResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), backup: z.string(), changed: z.number() }),
  failureSchema,
]);
export type SwitchResult = z.infer<typeof switchResultSchema>;

const sessionsResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), text: z.string() }),
  failureSchema,
]);
export type SessionsResult = z.infer<typeof sessionsResultSchema>;

/** One saved Paseo agent profile on this daemon, as `provider · model · thinking · mode`. */
export const profileSchema = z.object({ id: z.string(), name: z.string(), agent: z.string() });

const profilesResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), profiles: z.array(profileSchema) }),
  failureSchema,
]);
export type ProfilesResult = z.infer<typeof profilesResultSchema>;

export const statusRpc = defineRpc({ name: "preset.status", input: z.object({}), output: statusResultSchema });
export const previewRpc = defineRpc({
  name: "preset.preview",
  input: z.object({ preset: presetSchema }),
  output: previewResultSchema,
});
export const switchRpc = defineRpc({
  name: "preset.switch",
  input: z.object({ preset: presetSchema, fingerprint: z.string() }),
  output: switchResultSchema,
});
export const sessionsRpc = defineRpc({
  name: "preset.sessions",
  input: z.object({ preset: presetSchema }),
  output: sessionsResultSchema,
});
export const profilesRpc = defineRpc({ name: "preset.profiles", input: z.object({}), output: profilesResultSchema });
