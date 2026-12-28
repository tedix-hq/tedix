import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadArchive } from "./download-archive";
import { packagePostgres } from "./package-postgres";
import { packageScratch } from "./package-scratch";

const arch = process.argv[2];
if (arch !== "arm64" && arch !== "x64") throw new Error("Choose arm64 or x64.");
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(desktop, "../..");
const scratch = packageScratch("local");
const work = scratch.path;
const runtime = join(work, "runtime");
const bin = join(runtime, "bin");
const output = join(desktop, "local-workspace", arch);
const rootPackage = JSON.parse(
	readFileSync(join(root, "package.json"), "utf8"),
);
const bunVersion = rootPackage.packageManager.replace(/^bun@/, "");
const nodeVersion = "26.13.1";
const nodeName = `node-v${nodeVersion}-darwin-${arch}`;
const archiveCache = join(homedir(), ".cache", "tedix", "bun-archives");
const bunName = `bun-darwin-${arch === "arm64" ? "aarch64" : "x64"}`;

function run(executable: string, args: string[], cwd = work) {
	execFileSync(executable, args, { cwd, stdio: "inherit" });
}

async function download(url: string): Promise<Buffer> {
	for (let attempt = 1; ; attempt++) {
		let response: Response | undefined;
		try {
			response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
			if (response.ok) return Buffer.from(await response.arrayBuffer());
			await response.body?.cancel();
		} catch (error) {
			if (attempt === 3)
				throw new Error(`Could not download ${url}`, { cause: error });
		}
		if (response && !response.ok) {
			const { status } = response;
			if (attempt === 3 || (status !== 408 && status !== 429 && status < 500))
				throw new Error(`HTTP ${status} downloading ${url}`);
		}
		console.warn(`Retrying download of ${url} (${attempt + 1}/3)`);
		await Bun.sleep(attempt * 2_000);
	}
}

try {
	mkdirSync(bin, { recursive: true });
	const sources = join(work, "sources.tar");
	run("git", ["archive", "--format=tar", "-o", sources, "HEAD"], root);
	// Drizzle's per-migration snapshots are over 1 GB of JSON that only
	// `drizzle-kit generate` reads. Leaving them out cuts the first unpack
	// on a customer's Mac by about a third.
	run("/usr/bin/tar", [
		"-xf",
		sources,
		"-C",
		runtime,
		"--exclude",
		"packages/db/*drizzle*/*/snapshot.json",
	]);
	writeFileSync(
		join(runtime, "source-sha"),
		execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }),
	);

	const nodeBase = `https://nodejs.org/dist/v${nodeVersion}`;
	const name = `${nodeName}.tar.gz`;
	const node = await download(`${nodeBase}/${name}`);
	const checksums = (await download(`${nodeBase}/SHASUMS256.txt`)).toString();
	const expected = checksums
		.split("\n")
		.find((line) => line.endsWith(`  ${name}`))
		?.slice(0, 64);
	if (expected !== createHash("sha256").update(node).digest("hex"))
		throw new Error("Node download failed its checksum.");
	writeFileSync(join(work, name), node);
	run("/usr/bin/tar", [
		"-xf",
		name,
		`${nodeName}/bin/node`,
		`${nodeName}/LICENSE`,
	]);
	cpSync(join(work, nodeName, "bin", "node"), join(bin, "node"));
	cpSync(join(work, nodeName, "LICENSE"), join(bin, "node.LICENSE"));

	const bunArchive = `${bunName}.zip`;
	const bunRelease = await download(
		`https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v${bunVersion}`,
	);
	const metadata = JSON.parse(bunRelease.toString()) as {
		assets: { name: string; digest?: string; browser_download_url: string }[];
	};
	const asset = metadata.assets.find((item) => item.name === bunArchive);
	if (!asset) throw new Error("Bun release is missing the Mac binary.");
	const bun = await downloadArchive(
		asset.browser_download_url,
		asset.digest,
		archiveCache,
	);
	writeFileSync(join(work, bunArchive), bun);
	run("/usr/bin/unzip", ["-q", bunArchive]);
	cpSync(join(work, bunName, "bun"), join(bin, "bun"));
	symlinkSync("bun", join(bin, "bunx"));
	writeFileSync(
		join(bin, "bun.LICENSE"),
		await download(
			`https://raw.githubusercontent.com/oven-sh/bun/bun-v${bunVersion}/LICENSE.md`,
		),
	);

	await packagePostgres({
		arch,
		work,
		target: join(runtime, "postgres"),
		cacheDirectory: archiveCache,
	});

	const selectedPackages = [
		"tedix",
		"api",
		"mcp",
		"os",
		"workspace-do",
		"tedi-runtime",
		"mcp-ui",
		"db",
		"core-copy",
	];
	const install = (cpu: string) =>
		run(
			process.execPath,
			[
				"install",
				"--frozen-lockfile",
				"--ignore-scripts",
				"--os=darwin",
				`--cpu=${cpu}`,
				...selectedPackages.flatMap((name) => [
					"--filter",
					name === "tedix" ? name : `@tedix/${name}`,
				]),
			],
			runtime,
		);
	// Build the screens here, once, so a person's Mac does not. The build tools
	// are native, so another architecture's runtime is built with this Mac's and
	// then installed again.
	install(process.arch);
	execFileSync(
		process.execPath,
		["scripts/run-local.ts", "--demo", "--no-install", "--build-screens"],
		{
			cwd: runtime,
			stdio: "inherit",
			env: {
				...process.env,
				TEDIX_BUILD_SHA: readFileSync(
					join(runtime, "source-sha"),
					"utf8",
				).trim(),
			},
		},
	);
	if (arch !== process.arch) {
		run(
			"/usr/bin/find",
			[".", "-name", "node_modules", "-prune", "-exec", "rm", "-rf", "{}", "+"],
			runtime,
		);
		install(arch);
	}
	// Type declarations and source maps are a third of the files, and the first
	// unpack on a customer's Mac takes about as long as there are files to
	// create. Astro copies its own declarations when it starts, so those stay.
	run("/usr/bin/find", [
		join(runtime, "node_modules"),
		"-type",
		"f",
		"(",
		...["*.map", "*.d.ts", "*.d.mts", "*.d.cts"].flatMap((name, index) =>
			index ? ["-o", "-name", name] : ["-name", name],
		),
		")",
		"-not",
		"-path",
		"*/node_modules/astro/*",
		"-delete",
	]);
	mkdirSync(output, { recursive: true });
	const archive = join(output, "local-workspace.tar.gz");
	// Stage on the output volume so the final rename is atomic even with external TMPDIR.
	const stage = packageScratch("local", output);
	try {
		const partial = join(stage.path, "local-workspace.tar.gz");
		run("/usr/bin/tar", ["-czf", partial, "-C", runtime, "."]);
		renameSync(partial, archive);
	} finally {
		stage.cleanup();
	}
} finally {
	scratch.cleanup();
}
