import { saveComputerLimits } from "./computer-limits";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, afterAll, expect, test } from "bun:test";
import {
	dependencySeedsDir,
	dependencyCacheEntries,
	recordSpareSize,
	spareBytes,
	tryDependencyCacheLock,
} from "./lane-dependency-retention";
import { runRetention } from "./lane-retention";
import {
	recycleDependencyFolders,
	restoreDependencySeeds,
	saveDependencySeeds,
} from "./lane-dependency-seed";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { beginFileLock } from "./local-file-lock";

afterEach(() =>
	saveComputerLimits({ workspace: "test", organization: "org_test" }, null),
);

const root = mkdtempSync(join(tmpdir(), "tedix-seed-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function checkout(name: string, installed: boolean): string {
	const repo = join(root, name);
	mkdirSync(join(repo, "packages/a"), { recursive: true });
	writeFileSync(join(repo, "bun.lock"), "lockfile v1\n");
	if (installed) {
		mkdirSync(join(repo, "node_modules/dep"), { recursive: true });
		writeFileSync(join(repo, "node_modules/dep/index.js"), "");
		mkdirSync(join(repo, "node_modules/.bun/pkg@1"), { recursive: true });
		writeFileSync(join(repo, "node_modules/.bun/pkg@1/index.js"), "");
		symlinkSync(".bun/pkg@1", join(repo, "node_modules/pkg"));
		mkdirSync(join(repo, "packages/a/node_modules"), { recursive: true });
	}
	return repo;
}

test.skipIf(process.platform !== "darwin")(
	"a removed checkout's dependencies move into the next checkout instead of being deleted",
	async () => {
		const config = join(root, "config");
		const first = checkout("first", true);
		writeFileSync(
			join(first, "node_modules/dep/large.bin"),
			Buffer.alloc(8 * 1024 ** 2, 1),
		);
		saveDependencySeeds(first, config);
		const inode = statSync(join(first, "node_modules/dep/index.js")).ino;

		recycleDependencyFolders(first, config);
		expect(existsSync(join(first, "node_modules"))).toBe(false);
		expect(existsSync(join(first, "packages/a/node_modules"))).toBe(false);

		// Contents shared with the seed take no space of their own.
		const [left] = dependencyCacheEntries(config).filter(({ key }) => key);
		expect(spareBytes(left!.path)).toBeLessThan(1024 ** 2);

		// A spare outlives the 15-minute lock window and is kept like a seed.
		const later = Date.now() + 60 * 60_000;
		await runRetention({
			configDir: config,
			now: later,
			mode: "cache-only",
			freeDiskBytes: () => Infinity,
		});

		const next = checkout("next", false);
		restoreDependencySeeds(next, config);
		// Same inode: the spare was moved in, not cloned or reinstalled.
		expect(statSync(join(next, "node_modules/dep/index.js")).ino).toBe(inode);
		expect(existsSync(join(next, "packages/a/node_modules"))).toBe(true);
	},
);

test.skipIf(process.platform !== "darwin")(
	"spares of an older lockfile make room, and a busy lock only delays the move",
	async () => {
		const config = join(root, "config-full");
		const first = checkout("full-first", true);
		saveDependencySeeds(first, config);
		const outdated = join(
			dependencySeedsDir(config),
			`${"a".repeat(32)}.spare-${"0".repeat(36)}`,
		);
		mkdirSync(outdated);
		recordSpareSize(outdated, 1024 ** 3);
		saveComputerLimits(
			{ workspace: "test", organization: "org_test" },
			{ cleanup: { spareDependenciesGB: 1.073741824 } },
		);

		const lock = tryDependencyCacheLock(config)!;
		const recycling = runDependencySeedJob("recycle", first, config);
		await Bun.sleep(1_500);
		expect(existsSync(join(first, "node_modules"))).toBe(true);
		lock.release();

		expect(await recycling).toBe(1);
		expect(existsSync(join(first, "node_modules"))).toBe(false);
		expect(existsSync(outdated)).toBe(false);
	},
	30_000,
);

test("a job waiting for the cache lock keeps its place when another one queues behind it", async () => {
	const config = join(root, "config-queue");
	const directory = join(config, "dependency-seed-lock");
	const script = `
		const { waitForDependencyCacheLock } = await import(${JSON.stringify(join(import.meta.dir, "lane-dependency-retention.ts"))});
		const lock = waitForDependencyCacheLock(${JSON.stringify(config)}, 10_000);
		lock?.release();
		process.exit(lock ? 0 : 1);
	`;
	const held = tryDependencyCacheLock(config)!;
	const waiting = Bun.spawn([process.execPath, "-e", script]);
	const queued = () =>
		readdirSync(directory).filter((name) => name.endsWith(".json")).length > 1;
	while (!queued() && waiting.exitCode === null) await Bun.sleep(5);
	await Bun.sleep(500);
	const behind = beginFileLock(directory);
	try {
		held.release();
		expect(await waiting.exited).toBe(0);
	} finally {
		behind.release();
	}
}, 60_000);

test.skipIf(process.platform !== "darwin")(
	"the restore job leaves the event loop responsive and skips CMS template dependencies",
	async () => {
		const config = join(root, "config-templates");
		const first = checkout("templates-first", true);
		const template = join(first, "apps/cms/templates/blog");
		mkdirSync(join(template, "node_modules/dep"), { recursive: true });
		writeFileSync(join(template, "bun.lock"), "template lockfile\n");
		// The exclusion only proves anything if the template has a matching seed.
		expect(await runDependencySeedJob("save", first, config)).toBe(2);

		const next = checkout("templates-next", false);
		const nextTemplate = join(next, "apps/cms/templates/blog");
		mkdirSync(nextTemplate, { recursive: true });
		writeFileSync(join(nextTemplate, "bun.lock"), "template lockfile\n");
		let ticks = 0;
		const timer = setInterval(() => ticks++, 5);
		try {
			await runDependencySeedJob("restore", next, config);
		} finally {
			clearInterval(timer);
		}
		expect(existsSync(join(next, "node_modules/dep/index.js"))).toBe(true);
		// Cloned piece by piece: store entries arrive and links stay links.
		expect(readlinkSync(join(next, "node_modules/pkg"))).toBe(".bun/pkg@1");
		expect(existsSync(join(next, "node_modules/pkg/index.js"))).toBe(true);
		expect(existsSync(join(nextTemplate, "node_modules"))).toBe(false);
		expect(ticks).toBeGreaterThan(0);
	},
);
