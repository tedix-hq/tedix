import { lstat } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

type LinkContext = {
	repoRoot: string;
	publicRoot: string;
	exportedFiles: ReadonlySet<string> | null;
};

export async function validateLocalLinks(
	text: string,
	path: string,
	context: LinkContext,
): Promise<void> {
	const { repoRoot, publicRoot } = context;
	for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
		const target = match[1]?.trim();
		if (
			!target ||
			target.startsWith("#") ||
			target.startsWith("/") ||
			/^[a-z][a-z0-9+.-]*:/i.test(target)
		) {
			continue;
		}
		const withoutAnchor = target.split("#", 1)[0] ?? "";
		// The export copies this page to the repository root, so its links are
		// written relative to the root.
		if (path === resolve(publicRoot, "AGENTS.md")) {
			await requireRepositoryTarget(
				relative(repoRoot, path),
				target,
				decodeURIComponent(withoutAnchor),
				context,
			);
			continue;
		}
		const resolved = resolve(dirname(path), withoutAnchor);
		const fromPublicRoot = relative(publicRoot, resolved);
		if (fromPublicRoot === ".." || fromPublicRoot.startsWith("../")) {
			throw new Error(
				`${relative(repoRoot, path)}: local link leaves docs/public: ${target}`,
			);
		}
		if (
			!(await lstat(
				resolve(dirname(path), decodeURIComponent(withoutAnchor)),
			).catch(() => null))
		) {
			throw new Error(
				`${relative(repoRoot, path)}: local link target is missing: ${target}`,
			);
		}
	}
}

// docs/public/AGENTS.md is also written to the export root as AGENTS.md.
function isExported(path: string, exportedFiles: ReadonlySet<string>): boolean {
	return path === "AGENTS.md" || exportedFiles.has(path);
}

export async function requireRepositoryTarget(
	path: string,
	rawTarget: string,
	target: string,
	{ repoRoot, exportedFiles }: LinkContext,
): Promise<void> {
	const resolved = resolve(repoRoot, target);
	const fromRepoRoot = relative(repoRoot, resolved);
	if (fromRepoRoot === ".." || fromRepoRoot.startsWith("../")) {
		throw new Error(`${path}: local link leaves repository: ${rawTarget}`);
	}
	if (exportedFiles && isExported(path, exportedFiles)) {
		const readme = fromRepoRoot ? `${fromRepoRoot}/README.md` : "README.md";
		if (
			!isExported(fromRepoRoot, exportedFiles) &&
			!exportedFiles.has(readme)
		) {
			throw new Error(
				`${path}: local link target is not exported: ${rawTarget}`,
			);
		}
		return;
	}
	let stat;
	try {
		stat = await lstat(resolved);
	} catch {
		throw new Error(`${path}: local link target is missing: ${rawTarget}`);
	}
	if (stat.isDirectory()) {
		try {
			await lstat(resolve(resolved, "README.md"));
		} catch {
			throw new Error(
				`${path}: linked directory has no README.md: ${rawTarget}`,
			);
		}
	}
}
