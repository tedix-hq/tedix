import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

const emdashPin = (template: URL) => {
	const pkg = JSON.parse(
		readFileSync(new URL("package.json", template), "utf8"),
	);
	const version = pkg.dependencies?.emdash as string | undefined;
	if (!version)
		throw new Error(`${fileURLToPath(template)} does not pin emdash`);
	const patch = new URL(`patches/emdash@${version}.patch`, template);
	return `${version}:${existsSync(patch) ? readFileSync(patch, "utf8") : ""}`;
};

/**
 * Checks install only tedix, marketing and blank to save disk. Other starters
 * run tedix's EmDash CLI, which is only valid while they pin and patch the
 * same EmDash build.
 */
function emdashCli(template: URL) {
	const own = new URL("node_modules/emdash/dist/cli/index.mjs", template);
	if (existsSync(own)) return fileURLToPath(own);
	const tedix = new URL("../tedix/", template);
	if (emdashPin(template) !== emdashPin(tedix))
		throw new Error(
			`${fileURLToPath(template)} pins a different EmDash build than tedix; install it first`,
		);
	return fileURLToPath(
		new URL("node_modules/emdash/dist/cli/index.mjs", tedix),
	);
}

export async function createScaffoldDatabase(slug: string) {
	const directory = await mkdtemp(join(tmpdir(), `tedix-scaffold-${slug}-`));
	const template = new URL(`../templates/${slug}/`, import.meta.url);
	const cli = emdashCli(template);
	const database = join(directory, "site.db");
	const cleanup = () => rm(directory, { recursive: true, force: true });
	const run = (...args: string[]) =>
		exec("node", [cli, ...args], {
			cwd: directory,
			timeout: 30_000,
		});
	const apply = (seed: string) =>
		run("seed", seed, "--database", database, "--skip-media");
	try {
		await apply(fileURLToPath(new URL("seed/seed.json", template)));
		return { directory, database, run, apply, cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}
