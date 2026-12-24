import { spawnSync } from "node:child_process";
import { detachedGitEnv } from "./git-env";

/**
 * Unclassified workspaces default to `private` so export withholds them until
 * they receive an explicit classification.
 */
export const DECISIONS = [
	"private",
	"public-ecosystem",
	"public-product",
] as const;
export const LICENSE_CLASSES = [
	"agpl-product",
	"apache-ecosystem",
	"mit-ecosystem",
] as const;

export type PublicDecision = (typeof DECISIONS)[number];
export type LicenseClass = (typeof LICENSE_CLASSES)[number];

export interface SurfaceClassification {
	decision: PublicDecision;
	licenseClass: LicenseClass;
}

export interface PublicSurfaceManifest {
	schemaVersion: 1;
	approvalStatus: "owner-approved-pending-counsel" | "ratified";
	authority: {
		productSource: "public-main";
		managedBuildInput: "public-commit-plus-private-configuration";
		privateOpsAllowsPersistentProductPatches: false;
		privateOpsAllowed: string[];
		privateOpsForbidden: string[];
		securityEmbargo: {
			maximumDays: number;
			requiresAuditedIssue: boolean;
			requiresNamedOwner: boolean;
			requiresExpiry: boolean;
			requiresPublicBackportOrDisclosure: boolean;
		};
	};
	defaults: SurfaceClassification;
	overrides: Array<SurfaceClassification & { path: string }>;
}

const DEPENDENCY_GROUPS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

interface PackageManifest {
	name?: string;
	license?: string;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
}

interface LocalDependency {
	group: (typeof DEPENDENCY_GROUPS)[number];
	name: string;
	specifier: string;
	targets: string[];
}

/** A tracked first-party package manifest outside any `vendor/` tree. */
export interface WorkspaceCandidate {
	declaredLicense: string | null;
	localDependencies: LocalDependency[];
	name: string | null;
	path: string;
}

// One `git cat-file --batch` call reads every requested blob; spawning one
// `git show` per manifest cost ~2.4 s per inventory pass.
function readBlobs(
	repositoryRoot: string,
	commit: string,
	paths: string[],
): Map<string, string> {
	const result = spawnSync("git", ["cat-file", "--batch"], {
		cwd: repositoryRoot,
		env: detachedGitEnv(),
		input: paths.map((path) => `${commit}:${path}\n`).join(""),
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(
			result.stderr.toString("utf8").trim() || "git cat-file --batch failed",
		);
	}
	const stdout = result.stdout;
	const blobs = new Map<string, string>();
	let offset = 0;
	for (const path of paths) {
		const headerEnd = stdout.indexOf(0x0a, offset);
		if (headerEnd === -1) {
			throw new Error(`git cat-file --batch returned no entry for ${path}`);
		}
		const header = stdout.subarray(offset, headerEnd).toString("utf8");
		const [, type, sizeText] = header.split(" ");
		if (!type || type === "missing" || !sizeText) {
			throw new Error(`${commit}:${path} is not a readable object`);
		}
		const size = Number(sizeText);
		const contentStart = headerEnd + 1;
		blobs.set(
			path,
			stdout.subarray(contentStart, contentStart + size).toString("utf8"),
		);
		offset = contentStart + size + 1;
	}
	return blobs;
}

function isWithinRoot(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

function vendoredRoot(path: string): string | null {
	const segments = path.split("/");
	const vendorIndex = segments.indexOf("vendor");
	if (vendorIndex === -1 || !segments[vendorIndex + 1]) return null;
	return segments.slice(0, vendorIndex + 2).join("/");
}

/**
 * Every first-party package project at `ref`: each tracked `package.json` except
 * the root and vendored copies, with its dependency edges to other candidates.
 */
export function discoverWorkspaceCandidates(
	repositoryRoot: string,
	ref = "HEAD",
): WorkspaceCandidate[] {
	const commit = git(repositoryRoot, [
		"rev-parse",
		"--verify",
		`${ref}^{commit}`,
	]).trim();
	const trackedFiles = git(repositoryRoot, [
		"ls-tree",
		"-r",
		"--name-only",
		commit,
	])
		.split("\n")
		.filter(Boolean);
	const allManifestPaths = trackedFiles.filter(
		(path) => path !== "package.json" && path.endsWith("/package.json"),
	);
	const manifests = new Map(
		[...readBlobs(repositoryRoot, commit, allManifestPaths)].map(
			([path, text]) => [path, JSON.parse(text) as PackageManifest],
		),
	);
	const vendoredRoots = [
		...new Set(trackedFiles.map(vendoredRoot).filter((path) => path !== null)),
	];
	const isVendored = (path: string) =>
		vendoredRoots.some((root) => isWithinRoot(path, root));
	const manifestPaths = allManifestPaths.filter((path) => !isVendored(path));
	const packagePathsByName = new Map<string, string[]>();
	for (const manifestPath of manifestPaths) {
		const name = manifests.get(manifestPath)?.name;
		if (!name) continue;
		packagePathsByName.set(name, [
			...(packagePathsByName.get(name) ?? []),
			manifestPath.slice(0, -"/package.json".length),
		]);
	}
	for (const paths of packagePathsByName.values()) paths.sort();
	const vendoredPackageNames = new Set(
		allManifestPaths.filter(isVendored).flatMap((path) => {
			const name = manifests.get(path)?.name;
			return name ? [name] : [];
		}),
	);
	return manifestPaths.sort().map((manifestPath): WorkspaceCandidate => {
		const manifest = manifests.get(manifestPath) ?? {};
		const localDependencies = DEPENDENCY_GROUPS.flatMap((group) =>
			Object.entries(manifest[group] ?? {}).flatMap(
				([name, specifier]): LocalDependency[] => {
					const targets = packagePathsByName.get(name) ?? [];
					if (
						targets.length === 0 &&
						(!specifier.startsWith("workspace:") ||
							vendoredPackageNames.has(name))
					) {
						return [];
					}
					return [{ group, name, specifier, targets }];
				},
			),
		).sort((left, right) =>
			`${left.group}:${left.name}`.localeCompare(
				`${right.group}:${right.name}`,
			),
		);
		return {
			declaredLicense: manifest.license ?? null,
			localDependencies,
			name: manifest.name ?? null,
			path: manifestPath.slice(0, -"/package.json".length),
		};
	});
}

function git(repositoryRoot: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd: repositoryRoot,
		env: detachedGitEnv(),
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed`);
	}
	return result.stdout;
}
