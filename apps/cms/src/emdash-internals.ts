import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dist = new URL(
	"../templates/tedix/node_modules/emdash/dist/",
	import.meta.url,
);

/**
 * Imports an internal export from the EmDash build the starters ship.
 * EmDash bundles these into chunks whose file names and export aliases
 * change every release, so tests find them by the exported name.
 */
// biome-ignore lint/suspicious/noExplicitAny: EmDash publishes no declarations for its chunks.
export async function importEmDashInternal(name: string): Promise<any> {
	const exported = new RegExp(`^export \\{[^}]*\\b${name} as (\\w+)\\b`, "m");
	for (const file of readdirSync(dist).sort()) {
		if (!file.endsWith(".mjs")) continue;
		const path = fileURLToPath(new URL(file, dist));
		const alias = exported.exec(readFileSync(path, "utf8"))?.[1];
		if (alias) return (await import(path))[alias];
	}
	throw new Error(
		`EmDash internal ${name} not found in ${fileURLToPath(dist)}`,
	);
}
