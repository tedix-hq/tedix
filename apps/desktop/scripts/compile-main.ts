import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const appRoot = join(import.meta.dirname, "..");
const integrationsRoot = join(appRoot, "src", "integrations");
let configExpr = "undefined";
if (existsSync(integrationsRoot)) {
	for (const entry of readdirSync(integrationsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const candidate = join(integrationsRoot, entry.name, "desktop-target.ts");
		if (!existsSync(candidate)) continue;
		const mod = (await import(candidate)) as {
			threadHostDesktopConfig?: unknown;
		};
		if (mod.threadHostDesktopConfig) {
			configExpr = JSON.stringify(mod.threadHostDesktopConfig);
			break;
		}
	}
}

const channel = process.env.DESKTOP_CHANNEL || "stable";
const proc = Bun.spawnSync(
	[
		process.execPath,
		"build",
		"--define",
		`DESKTOP_CHANNEL=${JSON.stringify(channel)}`,
		"--define",
		`__TEDIX_DESKTOP_THREAD_HOST_CONFIG__=${configExpr}`,
		"src/main.ts",
		"src/preload.ts",
		"src/local-model-preload.ts",
		"--outdir",
		"out",
		"--target",
		"node",
		"--format",
		"cjs",
		"--external",
		"electron",
		"--entry-naming",
		"[name].cjs",
	],
	{ cwd: appRoot, stdout: "inherit", stderr: "inherit" },
);
process.exit(proc.exitCode);
