import type { Preset, StatusResult } from "../shared/contracts";

export const SCREEN_ID = "trigger-preset";
export const PRESET_TITLE = "모델 프리셋";
export const STATUS_KEY = ["trigger-preset", "status"] as const;

/** What each preset assigns, in the words the captain uses. */
export const PRESET_SUMMARY: Record<Preset, string> = {
  claude: "구현은 Claude Sonnet, 리뷰는 Claude Opus가 맡습니다.",
  glm: "구현은 GLM 5.3 Flash, 리뷰는 GLM 5.4가 맡습니다.",
  normal: "구현은 GLM 5.3 Flash, 리뷰는 GLM 5.4(기본 사고 수준)가 맡습니다.",
};

export const ROLE_LABEL = { owner: "구현·이슈 담당", review: "리뷰·PR 담당" } as const;

/** The preset in force, as short text; a Hub that matches none is called mixed. */
export function currentPreset(result: StatusResult | undefined): string | null {
  if (result?.status !== "ok") return null;
  return result.matches[0] ?? "혼합";
}
