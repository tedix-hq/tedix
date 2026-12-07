import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, machine, tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { nightlyVersionPattern } from "../src/version";

const [channel, version, ...args] = process.argv.slice(2);
const dir = args.includes("--dir");
const architectures = args.filter((arg) => arg !== "--dir");
const local = channel === "local";
const nightly = channel === "nightly";
if (
	(!local && !nightly && channel !== "stable") ||
	(local
		? version !== undefined
		: !version ||
			!(nightly ? nightlyVersionPattern : /^\d+\.\d+\.\d+$/).test(version) ||
			!architectures.length ||
			architectures.some((arch) => arch !== "arm64" && arch !== "x64"))
) {
	throw new Error(
		"Usage: bun run package stable|nightly VERSION arm64 [x64] [--dir], or bun run build:local",
	);
}
const archs = local ? [machine() === "arm64" ? "arm64" : "x64"] : architectures;
const name = local ? "Tedix Local Build" : nightly ? "Tedix Nightly" : "Tedix";
const artifactName = nightly
	? "Tedix-Nightly-${version}-darwin-${arch}.dmg"
	: pkg.build.dmg.artifactName;
const icon = nightly ? "assets/icon-nightly.png" : pkg.build.icon;
const output = local ? "dist/local" : nightly ? "dist/nightly" : "dist";

if (local) {
	execFileSync("bun", ["scripts/fetch-cli.ts", archs[0]!], {
		stdio: "inherit",
	});
	// The local build carries the on-this-Mac workspace, built from the
	// committed source, so it can be tried with no account and no cloud.
	execFileSync("bun", ["scripts/package-local-workspace.ts", archs[0]!], {
		stdio: "inherit",
	});
}
execFileSync("bun", ["run", "compile"], {
	stdio: "inherit",
	env: {
		...process.env,
		DESKTOP_CHANNEL: channel,
		...(local ? { DESKTOP_SOURCE_SHA: "" } : {}),
	},
});
const config = {
	...pkg.build,
	appId: nightly
		? "dev.tedix.desktop.nightly"
		: local
			? "dev.tedix.desktop.local"
			: pkg.build.appId,
	productName: name,
	icon,
	files: [...pkg.build.files, ...(nightly ? [icon] : [])],
	extraResources: pkg.build.extraResources,
	protocols:
		nightly || local
			? [{ name, schemes: [`tedix-${channel}`] }]
			: pkg.build.protocols,
	directories: { output },
	extraMetadata: { version: version ?? pkg.version },
	dmg: { ...pkg.build.dmg, artifactName },
};
const configDir = mkdtempSync(join(tmpdir(), "tedix-desktop-package-"));
try {
	const configPath = join(configDir, "electron-builder.json");
	writeFileSync(configPath, JSON.stringify(config));
	execFileSync(
		"node",
		[
			"node_modules/electron-builder/cli.js",
			"--config",
			configPath,
			"--publish",
			"never",
			"--mac",
			local || dir ? "dir" : "dmg",
			...archs.map((arch) => `--${arch}`),
		],
		{ stdio: "inherit" },
	);
} finally {
	rmSync(configDir, { recursive: true, force: true });
}

if (local) {
	const applications = join(homedir(), "Applications");
	mkdirSync(applications, { recursive: true });
	const bundle = `${name}.app`;
	const source = join(
		output,
		archs[0] === "arm64" ? "mac-arm64" : "mac",
		bundle,
	);
	const installed = join(applications, bundle);
	const staging = mkdtempSync(join(applications, ".tedix-local-"));
	const previous = join(staging, "previous.app");
	try {
		const next = join(staging, bundle);
		execFileSync("ditto", [source, next]);
		if (existsSync(installed)) renameSync(installed, previous);
		try {
			renameSync(next, installed);
		} catch (error) {
			if (existsSync(previous)) renameSync(previous, installed);
			throw error;
		}
		console.log(`Installed ${installed}`);
	} finally {
		if (!existsSync(previous) || existsSync(installed))
			rmSync(staging, { recursive: true, force: true });
	}
}
