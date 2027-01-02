import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, machine } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { nightlyVersionPattern } from "../src/version";
import { packageScratch } from "./package-scratch";

const [channel, version, ...args] = process.argv.slice(2);
const dir = args.includes("--dir");
/** A .deb and an AppImage for Linux instead of the Mac app. A Mac can build them. */
const linux = args.includes("--linux");
/**
 * A Nightly for a test Mac, signed with this Mac's own test identity so macOS
 * keeps its permissions when the next test build replaces it. Never a release.
 */
const test = args.includes("--test");
const architectures = args.filter(
	(arg) => arg !== "--dir" && arg !== "--linux" && arg !== "--test",
);
const local = channel === "local";
const nightly = channel === "nightly";
if (
	(!local && !nightly && channel !== "stable") ||
	(local && linux) ||
	(test && (!nightly || !dir || linux)) ||
	(local
		? version !== undefined
		: !version ||
			!(nightly ? nightlyVersionPattern : /^\d+\.\d+\.\d+$/).test(version) ||
			!architectures.length ||
			architectures.some((arch) => arch !== "arm64" && arch !== "x64"))
) {
	throw new Error(
		"Usage: bun run package stable|nightly VERSION arm64 [x64] [--linux] [--dir], bun run package nightly VERSION arm64 --dir --test, or bun run build:local",
	);
}
if (test && Object.keys(process.env).some((key) => key.startsWith("CSC_")))
	throw new Error(
		"A test build is never a release: unset the CSC_ signing variables.",
	);
const archs = local ? [machine() === "arm64" ? "arm64" : "x64"] : architectures;
const name = local ? "Tedix Local Build" : nightly ? "Tedix Nightly" : "Tedix";
const artifactName = nightly
	? "Tedix-Nightly-${version}-darwin-${arch}.dmg"
	: pkg.build.dmg.artifactName;
const linuxArtifactName = nightly
	? "Tedix-Nightly-${version}-linux-${arch}.${ext}"
	: pkg.build.linux.artifactName;
/** Both channels can be installed at once, so each has its own command and package. */
const linuxName = nightly
	? "tedix-desktop-nightly"
	: pkg.build.linux.executableName;
const icon = nightly ? "assets/icon-nightly.png" : pkg.build.icon;
const output = local
	? "dist/local"
	: test
		? "dist/test"
		: nightly
			? "dist/nightly"
			: "dist";

const fetchWorkspace =
	!local && !test && !linux && process.env.DESKTOP_WORKSPACE === "fetch";
if (local)
	execFileSync("bun", ["scripts/fetch-cli.ts", archs[0]!], {
		stdio: "inherit",
	});
execFileSync("bun", ["run", "compile"], {
	stdio: "inherit",
	env: {
		...process.env,
		DESKTOP_CHANNEL: channel,
		...(linux
			? { DESKTOP_SOURCE_SHA: "", DESKTOP_ARCHS: "", DESKTOP_WORKSPACE: "" }
			: {}),
		// Developer and test builds have no published files to download.
		...(local || test
			? { DESKTOP_ARCHS: archs.join(" "), LOCAL_WORKSPACE_FOLDER: "" }
			: {}),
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
	...(test
		? {
				mac: {
					...pkg.build.mac,
					extendInfo: { ...pkg.build.mac.extendInfo, TedixTestBuild: true },
				},
			}
		: {}),
	icon,
	files: [...pkg.build.files, ...(nightly ? [icon] : [])],
	// The Linux app has its own command-line tool (`fetch-cli.ts --linux`) and
	// no local workspace yet.
	extraResources: linux
		? [pkg.build.extraResources[0], { from: "cli/linux-${arch}", to: "cli" }]
		: fetchWorkspace
			? pkg.build.extraResources.filter(
					({ to }) => to !== "local-workspace.tar.gz",
				)
			: pkg.build.extraResources,
	protocols:
		nightly || local
			? [{ name, schemes: [`tedix-${channel}`] }]
			: pkg.build.protocols,
	directories: { output },
	extraMetadata: {
		version: version ?? pkg.version,
		desktopName: `${linuxName}.desktop`,
	},
	dmg: { ...pkg.build.dmg, artifactName },
	linux: {
		...pkg.build.linux,
		artifactName: linuxArtifactName,
		executableName: linuxName,
	},
	deb: { ...pkg.build.deb, packageName: linuxName },
};
const scratch = packageScratch("desktop");
try {
	const configPath = join(scratch.path, "electron-builder.json");
	writeFileSync(configPath, JSON.stringify(config));
	execFileSync(
		"node",
		[
			"node_modules/electron-builder/cli.js",
			"--config",
			configPath,
			"--publish",
			"never",
			...(linux
				? ["--linux", ...(dir ? ["dir"] : pkg.build.linux.target)]
				: ["--mac", local || dir ? "dir" : "dmg"]),
			...archs.map((arch) => `--${arch}`),
		],
		{ stdio: "inherit" },
	);
} finally {
	scratch.cleanup();
}

// The builder names this chip amd64 in a .deb and x86_64 in an AppImage; every
// other Tedix file calls it x64.
if (linux && !dir && archs.includes("x64"))
	for (const [ext, chip] of [
		["deb", "amd64"],
		["AppImage", "x86_64"],
	] as const) {
		const built = linuxArtifactName
			.replace("${version}", version!)
			.replace("${ext}", ext);
		renameSync(
			join(output, built.replace("${arch}", chip)),
			join(output, built.replace("${arch}", "x64")),
		);
	}

if (test)
	for (const arch of archs)
		execFileSync(
			"/bin/bash",
			[
				join(import.meta.dirname, "sign-local.sh"),
				join(output, arch === "arm64" ? "mac-arm64" : "mac", `${name}.app`),
				join(output, "tedix-test-build.pem"),
			],
			{ stdio: "inherit" },
		);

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
		execFileSync(
			"/bin/bash",
			[join(import.meta.dirname, "sign-local.sh"), next],
			{ stdio: "inherit" },
		);
		if (existsSync(installed)) renameSync(installed, previous);
		try {
			renameSync(next, installed);
		} catch (error) {
			if (existsSync(previous)) renameSync(previous, installed);
			throw error;
		}
		console.log(`Installed ${installed}`);
		// With this variable set, as in shells started by agent apps, `open`
		// hands it on and the app exits at once without a startup log.
		console.log(
			`Open it with: env -u ELECTRON_RUN_AS_NODE open "${installed}"`,
		);
	} finally {
		if (!existsSync(previous) || existsSync(installed))
			rmSync(staging, { recursive: true, force: true });
	}
}
