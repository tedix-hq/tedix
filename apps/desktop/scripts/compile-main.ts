import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const appRoot = join(import.meta.dirname, "..");
if (process.platform === "darwin") {
	const dir = join(appRoot, "out/mac-control");
	for (const arch of process.env.DESKTOP_SOURCE_SHA
		? ["arm64", "x64"]
		: [process.arch]) {
		for (const helper of ["mac-control", "mac-speech", "mac-screen"]) {
			mkdirSync(join(appRoot, "out", helper), { recursive: true });
			const build = Bun.spawnSync(
				[
					"xcrun",
					"swiftc",
					"-target",
					(arch === "arm64" ? "arm64" : "x86_64") + "-apple-macosx13.0",
					...readdirSync(join(appRoot, "native", helper))
						.filter((name) => name.endsWith(".swift"))
						.map((name) => `native/${helper}/${name}`),
					"-o",
					join(appRoot, "out", helper, arch),
				],
				{ cwd: appRoot, stderr: "inherit" },
			);
			if (build.exitCode) process.exit(build.exitCode);
		}
	}
	await Bun.write(
		join(dir, "LICENSE"),
		Bun.file(join(appRoot, "native/mac-control/LICENSE")),
	);
}
const integrationsRoot = join(appRoot, "src", "integrations");
let configExpr = "undefined";
if (existsSync(integrationsRoot)) {
	for (const entry of readdirSync(integrationsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const candidate = join(integrationsRoot, entry.name, "desktop-target.ts");
		if (!existsSync(candidate)) continue;
		const mod = (await import(candidate)) as {
			t3DesktopConfig?: unknown;
		};
		if (mod.t3DesktopConfig) {
			configExpr = JSON.stringify(mod.t3DesktopConfig);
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
		`DESKTOP_BUILT_AT=${JSON.stringify(new Date().toISOString())}`,
		"--define",
		`__TEDIX_DESKTOP_T3_CONFIG__=${configExpr}`,
		"src/main.ts",
		"src/preload.ts",
		"src/mac-voice-preload.ts",
		"src/mac-assist-preload.ts",
		"src/mac-tour-preload.ts",
		"src/browser-passkeys-preload.ts",
		"src/sign-in-preload.ts",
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
if (proc.exitCode !== 0) process.exit(proc.exitCode);
if (
	process.platform === "darwin" &&
	process.env.TEDIX_AZURE_MAC_VOICE === "1"
) {
	const input = Bun.spawnSync(
		[
			"xcrun",
			"swiftc",
			"scripts/mac-voice-input.swift",
			"-o",
			"out/mac-voice-input",
		],
		{ cwd: appRoot, stdout: "inherit", stderr: "inherit" },
	);
	process.exit(input.exitCode);
}
