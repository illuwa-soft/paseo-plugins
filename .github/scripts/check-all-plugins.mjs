import { readdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

export function discoverPlugins(root) {
  const plugins = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(root, name, "paseo-plugin.json")))
    .sort();
  if (plugins.length === 0) throw new Error("No plugin manifests found");
  return plugins;
}

export function buildPlan(root, base) {
  if (!base || base.startsWith("-")) throw new Error("A base ref is required");
  const plugins = discoverPlugins(root);
  const scripts = ["check-plugin-consistency", "check-changelog-bump", "check-lucide-icons", "check-comment-language"];
  return [
    { command: process.execPath, args: ["--test", ".github/scripts/check-all-plugins.test.mjs"], cwd: root },
    ...scripts.map((script) => ({
      command: process.execPath,
      args: [`.github/scripts/${script}.mjs`, ...(script === "check-changelog-bump" ? [base] : []), ...plugins],
      cwd: root,
    })),
    ...plugins.flatMap((plugin) => [["ci"], ["run", "typecheck"], ["test"]].map((args) => ({ command: "npm", args, cwd: join(root, plugin) }))),
  ];
}

export function runPlan(plan, execute = spawnSync) {
  for (const step of plan) {
    console.log(JSON.stringify(step));
    const result = execute(step.command, step.args, { cwd: step.cwd, stdio: "inherit", shell: false });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Check failed (${result.status ?? result.signal}): ${step.command} ${step.args.join(" ")}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error("Usage: node .github/scripts/check-all-plugins.mjs <base-ref>");
    runPlan(buildPlan(process.cwd(), process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
