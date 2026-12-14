import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ProfilesResult } from "../shared/contracts";
import { describeError } from "./command";

type ConfigReader = Pick<PluginHandlerContext["paseo"], "config">;

/**
 * The daemon's saved agent profiles, read only. A preset never touches them; they are shown beside the
 * triggers so the screen names every model this daemon starts. Only names and model fields leave here.
 */
export async function listProfiles(paseo: ConfigReader): Promise<ProfilesResult> {
  try {
    const { config } = await paseo.config.get();
    return {
      status: "ok",
      profiles: (config.agentProfiles ?? []).map((profile) => ({
        id: profile.id,
        name: profile.name,
        agent: [profile.provider, profile.model, profile.thinkingOptionId, profile.modeId].filter(Boolean).join(" · "),
      })),
    };
  } catch (error) {
    return { status: "error", message: `에이전트 프로필을 읽지 못했습니다.\n${describeError(error)}` };
  }
}
