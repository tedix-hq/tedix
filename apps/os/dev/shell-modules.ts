import { fileURLToPath } from "node:url";

interface ModuleGraph {
	getModuleInfo(id: string): { importedIds: readonly string[] } | null;
}

/**
 * The layouts around every signed-in page, and Home. Without Home here its own
 * file asks for the whole shared app file, Markdown included, to use a few parts
 * of it, and Home downloads far more than the other pages save.
 */
const SHELL_ROUTES = ["_session", "_session/_tenant", "_session/_tenant/index"];

/**
 * Names the build file for a module that the signed-in shell or Home needs
 * before it can show. Without it, a table, form or date picker that many other
 * pages share comes along with the first page.
 */
export function shellChunkName() {
	let members: Set<string> | undefined;
	return (id: string, graph: ModuleGraph) => {
		if (!members) {
			members = new Set();
			const queue = SHELL_ROUTES.map(
				(route) =>
					`${fileURLToPath(new URL(`../src/routes/${route}.tsx`, import.meta.url))}?tsr-split=component`,
			);
			for (const next of queue) {
				// The icon barrel names every icon in the app, not the shell's own.
				if (members.has(next) || next.includes("@phosphor-icons")) continue;
				const module = graph.getModuleInfo(next);
				if (!module)
					throw new Error(`The build has no module ${next} for the shell file`);
				members.add(next);
				queue.push(...module.importedIds);
			}
		}
		return members.has(id) ? "shell" : null;
	};
}
