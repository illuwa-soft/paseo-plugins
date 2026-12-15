import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dataDir } from "./paths";

const original = process.env.PASEO_HOME;
afterEach(() => {
  if (original === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = original;
});

describe("dataDir", () => {
  it("lives under the plugin-data directory of PASEO_HOME", () => {
    process.env.PASEO_HOME = "/tmp/some-home";
    expect(dataDir()).toBe("/tmp/some-home/plugin-data/auto-pin");
  });

  it("falls back to ~/.paseo", () => {
    delete process.env.PASEO_HOME;
    expect(dataDir()).toBe(join(homedir(), ".paseo", "plugin-data", "auto-pin"));
  });
});
