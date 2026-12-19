import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const deployedApps = {
	api: "apps/api",
	os: "apps/os",
	builder: "apps/cms",
	mcp: "apps/mcp",
	tedi: "apps/tedi-runtime",
	cms: "apps/cms",
	desktop: "apps/desktop",
	cli: "packages/cli",
} as const;

export type DeployedApp = keyof typeof deployedApps;

export const shipSurfaceNames: Partial<Record<DeployedApp, string>> = {
	api: "api",
	os: "os",
	builder: "cms",
	mcp: "mcp",
	tedi: "tedi-runtime",
	cms: "cms-runtime",
};

// Released apps (desktop, cli) owe a new publication only for changes to
// their own source. Shared packages and root dependency markers adopt into
// the next release instead, and Ship's certified plan names only Worker
// surfaces, so an inferred release target could never be exempted.
export const releaseSurfaces = new Set(
	(Object.keys(deployedApps) as DeployedApp[]).filter(
		(service) => !shipSurfaceNames[service],
	),
);

export function serviceProbePath(service: DeployedApp): string {
	return service === "desktop"
		? "/desktop/latest.json"
		: service === "cli"
			? "/latest.json"
			: service === "cms"
				? "/health/"
				: "/health";
}

export function deploymentPaths(repo: string): Map<string, Set<string>> {
	const manifests = new Map<string, { path: string; dependencies: string[] }>();
	for (const parent of ["apps", "packages"]) {
		if (!existsSync(join(repo, parent))) continue;
		for (const entry of readdirSync(join(repo, parent))) {
			const path = `${parent}/${entry}`;
			const file = join(repo, path, "package.json");
			if (!existsSync(file)) continue;
			const manifest = JSON.parse(readFileSync(file, "utf8"));
			manifests.set(manifest.name, {
				path,
				dependencies: Object.keys({
					...manifest.dependencies,
					...manifest.devDependencies,
				}),
			});
		}
	}
	return new Map(
		Object.entries(deployedApps).map(([service, app]) => {
			const paths = new Set([`${app}/`]);
			const visited = new Set<string>();
			const visit = (name: string) => {
				if (visited.has(name)) return;
				visited.add(name);
				const manifest = manifests.get(name);
				if (!manifest) return;
				const path = `${manifest.path}/`;
				paths.add(path);
				for (const dependency of manifest.dependencies) visit(dependency);
			};
			for (const [name, manifest] of manifests)
				if (manifest.path === app) visit(name);
			return [service, paths];
		}),
	);
}
