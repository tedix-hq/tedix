import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PREPARED_DATA } from "../../../scripts/lib/native-postgres";
import { archiveCache, downloadArchive } from "./download-archive";
import { packagePostgres } from "./package-postgres";
import { packageScratch } from "./package-scratch";
import { pruneLocalWorkspace } from "./prune-local-workspace";

type Arch = "arm64" | "x64";
const archs = [...new Set(process.argv.slice(2))] as Arch[];
if (!archs.length || archs.some((arch) => arch !== "arm64" && arch !== "x64"))
	throw new Error("Choose arm64, x64 or both.");
/** Leaves each workspace as a folder, for a release that signs the programs in
 * it before it packs them, instead of unpacking and packing them again. */
const asFolder = Boolean(process.env.LOCAL_WORKSPACE_FOLDER);
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(desktop, "../..");
const scratch = packageScratch("local");
const work = scratch.path;
const rootPackage = JSON.parse(
	readFileSync(join(root, "package.json"), "utf8"),
);
const bunVersion = rootPackage.packageManager.replace(/^bun@/, "");
const nodeVersion = "26.15.1";

async function run(
	executable: string,
	args: string[],
	cwd = work,
	env = process.env,
) {
	const child = Bun.spawn([executable, ...args], {
		cwd,
		env,
		stdio: ["ignore", "inherit", "inherit"],
	});
	if ((await child.exited) !== 0)
		throw new Error(`${executable} ${args[0]} failed (${child.exitCode}).`);
}

async function timed<T>(step: string, work: () => Promise<T>): Promise<T> {
	const start = performance.now();
	const result = await work();
	const seconds = Math.round((performance.now() - start) / 1000);
	console.log(`Local workspace: ${step} took ${seconds}s`);
	return result;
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

/** Node, Bun and Postgres for one processor type, checked against digests. */
async function addPrograms(arch: Arch, runtime: string) {
	const work = join(scratch.path, `programs-${arch}`);
	const bin = join(runtime, "bin");
	mkdirSync(work, { recursive: true });
	mkdirSync(bin, { recursive: true });
	const nodeName = `node-v${nodeVersion}-darwin-${arch}`;
	const nodeBase = `https://nodejs.org/dist/v${nodeVersion}`;
	const name = `${nodeName}.tar.gz`;
	const checksums = (await download(`${nodeBase}/SHASUMS256.txt`)).toString();
	const expected = checksums
		.split("\n")
		.find((line) => line.endsWith(`  ${name}`))
		?.slice(0, 64);
	writeFileSync(
		join(work, name),
		await downloadArchive(
			`${nodeBase}/${name}`,
			`sha256:${expected}`,
			archiveCache,
		),
	);
	await run(
		"/usr/bin/tar",
		["-xf", name, `${nodeName}/bin/node`, `${nodeName}/LICENSE`],
		work,
	);
	cpSync(join(work, nodeName, "bin", "node"), join(bin, "node"));
	cpSync(join(work, nodeName, "LICENSE"), join(bin, "node.LICENSE"));

	const bunName = `bun-darwin-${arch === "arm64" ? "aarch64" : "x64"}`;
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
	await run("/usr/bin/unzip", ["-q", bunArchive], work);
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
}

/**
 * The empty database a first start copies. Both processor types lay out the
 * data alike, so this Mac's Postgres makes the one both packages get.
 */
async function prepareDatabase(source: string): Promise<string> {
	const work = join(scratch.path, "database");
	const postgres = join(work, "postgres");
	mkdirSync(work);
	await packagePostgres({
		arch: process.arch as Arch,
		work,
		target: postgres,
		cacheDirectory: archiveCache,
	});
	await run(
		process.execPath,
		["scripts/prepare-local-database.ts", postgres],
		source,
	);
	return join(postgres, PREPARED_DATA);
}

const selectedPackages = [
	"tedix",
	"api",
	"mcp",
	"os",
	"workspace-do",
	"tedi-runtime",
	"skill-runtime",
	"mcp-ui",
	"db",
	"core-copy",
];
const install = (cpu: string, runtime: string) =>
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

/** The source with everything built, so a person's Mac does not build it. */
async function buildSource(runtime: string) {
	mkdirSync(runtime, { recursive: true });
	const sources = join(work, "sources.tar");
	await run("git", ["archive", "--format=tar", "-o", sources, "HEAD"], root);
	// Drizzle's per-migration snapshots are over 1 GB of JSON that only
	// `drizzle-kit generate` reads. Leaving them out cuts the first unpack
	// on a customer's Mac by about a third.
	await run("/usr/bin/tar", [
		"-xf",
		sources,
		"-C",
		runtime,
		"--exclude",
		"packages/db/*drizzle*/*/snapshot.json",
		// About 4,100 test files and old CLI release notes nothing there reads.
		...["*.test.ts", "*.test.tsx", "*.test.js", ".changeset"].flatMap(
			(pattern) => ["--exclude", pattern],
		),
	]);
	const sha = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	});
	writeFileSync(join(runtime, "source-sha"), sha);
	// The build tools are native, so this Mac's are installed first.
	await timed("install", () => install(process.arch, runtime));
	await timed("builds", () =>
		run(
			process.execPath,
			["scripts/run-local.ts", "--desktop", "--no-install", "--build-only"],
			runtime,
			{ ...process.env, TEDIX_BUILD_SHA: sha.trim() },
		),
	);
}

async function pack(arch: Arch, runtime: string) {
	await pruneLocalWorkspace(runtime);
	// Type declarations and source maps are a third of what is left.
	await run("/usr/bin/find", [
		join(runtime, "node_modules"),
		"-type",
		"f",
		"(",
		...["*.map", "*.d.ts", "*.d.mts", "*.d.cts"].flatMap((name, index) =>
			index ? ["-o", "-name", name] : ["-name", name],
		),
		")",
		"-delete",
	]);
	const output = join(desktop, "local-workspace", arch);
	mkdirSync(output, { recursive: true });
	if (asFolder) {
		const folder = join(output, "workspace");
		rmSync(folder, { recursive: true, force: true });
		return run("/bin/mv", [runtime, folder]);
	}
	const archive = join(output, "local-workspace.tar.gz");
	// Stage on the output volume so the final rename is atomic even with external TMPDIR.
	const stage = packageScratch("local", output);
	try {
		const partial = join(stage.path, "local-workspace.tar.gz");
		// Otherwise macOS adds a hidden companion for nearly every file, which
		// doubles the work here and on a person's first start.
		await run("/usr/bin/tar", [
			"--no-mac-metadata",
			"--no-xattrs",
			"-czf",
			partial,
			"-C",
			runtime,
			".",
		]);
		renameSync(partial, archive);
	} finally {
		stage.cleanup();
	}
}

try {
	const native = join(work, "runtime");
	await buildSource(native);
	// The builds are the same for both processor types; only the installed
	// packages and the programs differ.
	const others = archs.filter((arch) => arch !== process.arch);
	for (const arch of others) {
		const runtime = join(work, `runtime-${arch}`);
		const copy = join(work, "built.tar");
		mkdirSync(runtime);
		await run("/usr/bin/tar", [
			"-cf",
			copy,
			"-C",
			native,
			"--exclude",
			"node_modules",
			".",
		]);
		await run("/usr/bin/tar", ["-xf", copy, "-C", runtime]);
		await timed(`${arch} install`, () => install(arch, runtime));
	}
	const database = await timed("database", () => prepareDatabase(native));
	await Promise.all(
		archs.map(async (arch) => {
			const runtime = others.includes(arch)
				? join(work, `runtime-${arch}`)
				: native;
			await timed(`${arch} programs`, () => addPrograms(arch, runtime));
			cpSync(database, join(runtime, "postgres", PREPARED_DATA));
			await timed(`${arch} packing`, () => pack(arch, runtime));
		}),
	);
} finally {
	scratch.cleanup();
}
