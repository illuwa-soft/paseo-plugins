import { expect, test } from "vitest";
import { listProfiles } from "./profiles";

type Reader = Parameters<typeof listProfiles>[0];
const reader = (get: () => Promise<unknown>) => ({ config: { get } }) as unknown as Reader;

test("profiles come back as name and model fields only", async () => {
  const result = await listProfiles(reader(async () => ({
    requestId: "r",
    config: {
      agentProfiles: [
        { id: "glm-implement", name: "implement (glm)", provider: "glm-implement", model: "haiku", modeId: "auto", thinkingOptionId: "medium", systemPrompt: "secret" },
        { id: "bare", name: "bare", provider: "claude" },
      ],
    },
  })));
  expect(result).toEqual({
    status: "ok",
    profiles: [
      { id: "glm-implement", name: "implement (glm)", agent: "glm-implement · haiku · medium · auto" },
      { id: "bare", name: "bare", agent: "claude" },
    ],
  });
});

test("no profiles is an empty list, and a failed read is an error", async () => {
  expect(await listProfiles(reader(async () => ({ requestId: "r", config: {} })))).toEqual({ status: "ok", profiles: [] });
  expect(await listProfiles(reader(() => Promise.reject(new Error("closed"))))).toMatchObject({ status: "error", message: expect.stringContaining("closed") });
});
