import {
	existsSync,
	globSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

/** What the start commands run, and what `local-preview.config.mts` loads. */
const PROGRAMS = ["wrangler", "vite-plus", "@cloudflare/vite-plugin"];

/** The package links in a `node_modules` folder. */
function packageLinks(folder: string): string[] {
	if (!existsSync(folder)) return [];
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isSymbolicLink()) return [path];
		return entry.isDirectory() && entry.name.startsWith("@")
			? packageLinks(path)
			: [];
	});
}

/**
 * Removes what only the builds needed: a start runs the finished builds, so
 * most packages and most of our own source are never read. The first unpack
 * on a person's Mac takes about as long as there are files to create.
 */
export async function pruneLocalWorkspace(folder: string): Promise<void> {
	const runtime = realpathSync(folder);
	const store = join(runtime, "node_modules/.bun");
	// Bundling the scripts a start runs lists every file they import.
	const { metafile } = await Bun.build({
		entrypoints: globSync(
			[
				"scripts/{run-local,dev-local,local-*}.ts",
				"apps/core-copy/scripts/apply-local-schema.ts",
			],
			{ cwd: runtime },
		).map((script) => join(runtime, script)),
		target: "bun",
		metafile: true,
	});
	const imported = new Set(
		Object.keys(metafile!.inputs).map((file) => resolve(file)),
	);

	const kept = new Set<string>();
	const queue: string[] = [];
	const keep = (path: string) => {
		if (!path.startsWith(store + sep)) return;
		const entry = path.slice(store.length + 1).split(sep)[0]!;
		if (kept.has(entry)) return;
		kept.add(entry);
		queue.push(entry);
	};
	for (const name of PROGRAMS)
		keep(realpathSync(join(runtime, "node_modules", name)));
	for (const file of imported) keep(file);
	for (let entry = queue.pop(); entry; entry = queue.pop())
		for (const link of packageLinks(join(store, entry, "node_modules")))
			if (existsSync(link)) keep(realpathSync(link));

	const entries = readdirSync(store).filter((name) => name !== "node_modules");
	for (const entry of entries)
		if (!kept.has(entry))
			rmSync(join(store, entry), { recursive: true, force: true });
	for (const folder of [
		join(store, "node_modules"),
		...globSync(["node_modules", "{apps,packages}/*/node_modules"], {
			cwd: runtime,
		}).map((path) => join(runtime, path)),
	])
		for (const link of packageLinks(folder))
			if (!existsSync(link)) rmSync(link);

	const sources = globSync("{apps,packages}/*/src/**/*.{ts,tsx}", {
		cwd: runtime,
		exclude: (path) => String(path).endsWith("node_modules"),
	})
		.map((path) => join(runtime, path))
		.filter((path) => !imported.has(path));
	for (const file of sources) rmSync(file);
	console.log(
		`Local workspace: kept ${kept.size} of ${entries.length} packages, removed ${sources.length} source files`,
	);
}
