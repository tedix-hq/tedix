import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { dependencySeedsDir } from "./lane-dependency-retention";
import { runRetention } from "./lane-retention";
import {
	recycleDependencyFolders,
	restoreDependencySeeds,
	saveDependencySeeds,
} from "./lane-dependency-seed";
import { runDependencySeedJob } from "./lane-dependency-seed-job";

const root = mkdtempSync(join(tmpdir(), "tedix-seed-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function checkout(name: string, installed: boolean): string {
	const repo = join(root, name);
	mkdirSync(join(repo, "packages/a"), { recursive: true });
	writeFileSync(join(repo, "bun.lock"), "lockfile v1\n");
	if (installed) {
		mkdirSync(join(repo, "node_modules/dep"), { recursive: true });
		writeFileSync(join(repo, "node_modules/dep/index.js"), "");
		mkdirSync(join(repo, "packages/a/node_modules"), { recursive: true });
	}
	return repo;
}

test.skipIf(process.platform !== "darwin")(
	"a removed checkout's dependencies move into the next checkout instead of being deleted",
	async () => {
		const config = join(root, "config");
		const first = checkout("first", true);
		expect(saveDependencySeeds(first, config)).toBe(1);
		const inode = statSync(join(first, "node_modules/dep/index.js")).ino;

		expect(recycleDependencyFolders(first, config)).toBe(1);
		expect(existsSync(join(first, "node_modules"))).toBe(false);
		expect(existsSync(join(first, "packages/a/node_modules"))).toBe(false);

		// A spare outlives the 15-minute lock window and is kept like a seed.
		const later = Date.now() + 60 * 60_000;
		expect(
			(
				await runRetention({
					configDir: config,
					now: later,
					mode: "cache-only",
					freeDiskBytes: () => Infinity,
				})
			).dependencyCachePruned,
		).toBe(0);

		const next = checkout("next", false);
		expect(restoreDependencySeeds(next, config)).toBe(1);
		// Same inode: the spare was moved in, not cloned or reinstalled.
		expect(statSync(join(next, "node_modules/dep/index.js")).ino).toBe(inode);
		expect(existsSync(join(next, "packages/a/node_modules"))).toBe(true);
		expect(readdirSync(dependencySeedsDir(config))).toHaveLength(1);
	},
);

test.skipIf(process.platform !== "darwin")(
	"a new checkout does not receive the CMS templates' dependencies",
	() => {
		const config = join(root, "config-templates");
		const first = checkout("templates-first", true);
		const template = join(first, "apps/cms/templates/blog");
		mkdirSync(join(template, "node_modules/dep"), { recursive: true });
		writeFileSync(join(template, "bun.lock"), "template lockfile\n");
		expect(saveDependencySeeds(first, config)).toBe(2);

		const next = checkout("templates-next", false);
		const nextTemplate = join(next, "apps/cms/templates/blog");
		mkdirSync(nextTemplate, { recursive: true });
		writeFileSync(join(nextTemplate, "bun.lock"), "template lockfile\n");
		expect(restoreDependencySeeds(next, config)).toBe(1);
		expect(existsSync(join(next, "node_modules"))).toBe(true);
		expect(existsSync(join(nextTemplate, "node_modules"))).toBe(false);
	},
);

test.skipIf(process.platform !== "darwin")(
	"a dependency seed job runs in its own process and leaves the event loop free",
	async () => {
		const config = join(root, "job-config");
		const first = checkout("job-first", true);
		expect(await runDependencySeedJob("save", first, config)).toBe(1);
		const next = checkout("job-next", false);
		let ticks = 0;
		const timer = setInterval(() => ticks++, 5);
		const restored = await runDependencySeedJob("restore", next, config);
		clearInterval(timer);
		expect(restored).toBe(1);
		expect(existsSync(join(next, "node_modules/dep/index.js"))).toBe(true);
		expect(ticks).toBeGreaterThan(0);
	},
);
