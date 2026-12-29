import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { t3ModulePath } from "../src/t3";
import { buildVersion } from "./build-version";
import { terminalDaemon } from "./terminal-daemon";

const root = join(import.meta.dir, "..");
const baseVersion = buildVersion(root);
const args = process.argv.slice(2);
const release = args.includes("--release");
const target = args.filter((arg) => arg !== "--release")[0];
const version = release
	? baseVersion
	: `${baseVersion}+${execFileSync("git", ["rev-parse", "--short=9", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim()}`;
const hostOs = process.platform === "darwin" ? "darwin" : process.platform;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const resolvedTarget = target ?? `bun-${hostOs}-${hostArch}`;
const [runtime, os, arch] = resolvedTarget.split("-");
if (runtime !== "bun" || !os || !arch) {
	throw new Error(`Invalid Bun compile target: ${resolvedTarget}`);
}

const dist = join(root, "dist");
mkdirSync(dist, { recursive: true });
const extension = os === "windows" ? ".exe" : "";
const outfile = join(dist, `tedix-${baseVersion}-${os}-${arch}${extension}`);
const tempDirs = [root, join(root, "../..")];
const existingTemps = new Set(
	tempDirs.flatMap((dir) =>
		readdirSync(dir)
			.filter((name) => name.endsWith(".bun-build"))
			.map((name) => join(dir, name)),
	),
);
const cleanupTemps = () => {
	for (const dir of tempDirs) {
		for (const name of readdirSync(dir).filter((entry) =>
			entry.endsWith(".bun-build"),
		)) {
			const path = join(dir, name);
			if (!existingTemps.has(path)) unlinkSync(path);
		}
	}
};
const result = await Bun.build({
	// macOS builds carry the program that keeps live terminals.
	entrypoints: [
		join(root, "src/index.ts"),
		...(os === "darwin" ? [await terminalDaemon(root, arch)] : []),
	],
	loader: { ".daemon": "file" },
	root,
	compile: {
		outfile,
		target: resolvedTarget as Bun.Build.CompileTarget,
	},
	define: {
		__TEDIX_CLI_VERSION__: JSON.stringify(version),
		__TEDIX_T3_MODULE__: JSON.stringify(t3ModulePath()),
	},
	minify: true,
	// Compile ahead of time so each command starts without parsing the program.
	bytecode: true,
	format: "esm",
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	cleanupTemps();
	process.exit(1);
}
cleanupTemps();
if (!extension) chmodSync(outfile, 0o755);
console.log(outfile);
