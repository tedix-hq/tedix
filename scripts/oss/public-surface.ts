#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { detachedGitEnv } from "./git-env";
import {
	DECISIONS,
	discoverWorkspaceCandidates,
	LICENSE_CLASSES,
	type LicenseClass,
	type PublicDecision,
	type PublicSurfaceManifest,
	type SurfaceClassification,
	type WorkspaceCandidate,
} from "./public-surface-discovery";
import { licenseMetadataErrors } from "./public-surface-licenses";

const REQUIRED_DEFAULT_DECISION = "private";

export type ResolvedPublicWorkspace = SurfaceClassification &
	WorkspaceCandidate;

export interface PublicSurfaceResult {
	errors: string[];
	warnings: string[];
	resolved: ResolvedPublicWorkspace[];
	summary: {
		agplProduct: number;
		apacheEcosystem: number;
		mitEcosystem: number;
		private: number;
		publicEcosystem: number;
		publicProduct: number;
		workspaces: number;
	};
}

/** Workspace roots the export may copy: everything not classified `private`. */
export function publicWorkspaceRoots(result: PublicSurfaceResult): string[] {
	return result.resolved
		.filter((entry) => entry.decision !== "private")
		.map((entry) => entry.path)
		.sort();
}

/** Workspace roots the export must withhold, including nested ones. */
export function privateWorkspaceRoots(result: PublicSurfaceResult): string[] {
	return result.resolved
		.filter((entry) => entry.decision === "private")
		.map((entry) => entry.path)
		.sort();
}

function isDecision(value: string): value is PublicDecision {
	return DECISIONS.includes(value as PublicDecision);
}

function isLicenseClass(value: string): value is LicenseClass {
	return LICENSE_CLASSES.includes(value as LicenseClass);
}

export function validatePublicSurface(
	manifest: PublicSurfaceManifest,
	candidates: WorkspaceCandidate[],
): PublicSurfaceResult {
	const errors: string[] = [];
	const warnings: string[] = [];
	const candidatePaths = candidates.map((candidate) => candidate.path).sort();
	const candidatePathSet = new Set(candidatePaths);
	if (manifest.schemaVersion !== 1) errors.push("unsupported manifest schema");
	if (!isDecision(manifest.defaults.decision)) {
		errors.push(`invalid default decision: ${manifest.defaults.decision}`);
	} else if (manifest.defaults.decision !== REQUIRED_DEFAULT_DECISION) {
		// The default is what an UNCLASSIFIED workspace inherits. Anything other
		// than `private` publishes source nobody reviewed.
		errors.push(
			`default decision must be ${REQUIRED_DEFAULT_DECISION} so an unclassified workspace fails closed: ${manifest.defaults.decision}`,
		);
	}
	if (!isLicenseClass(manifest.defaults.licenseClass)) {
		errors.push(
			`invalid default license class: ${manifest.defaults.licenseClass}`,
		);
	}

	const overrides = new Map<string, SurfaceClassification>();
	for (const override of manifest.overrides) {
		if (!candidatePathSet.has(override.path)) {
			errors.push(`override references unknown workspace: ${override.path}`);
		}
		if (overrides.has(override.path)) {
			errors.push(`duplicate workspace override: ${override.path}`);
		}
		if (!isDecision(override.decision)) {
			errors.push(
				`invalid decision for ${override.path}: ${override.decision}`,
			);
		}
		if (!isLicenseClass(override.licenseClass)) {
			errors.push(
				`invalid license class for ${override.path}: ${override.licenseClass}`,
			);
		}
		overrides.set(override.path, override);
	}
	for (const path of candidatePaths) {
		if (!overrides.has(path)) {
			errors.push(`workspace requires explicit classification: ${path}`);
		}
	}

	const resolved = candidates
		.map((candidate): ResolvedPublicWorkspace => ({
			...(overrides.get(candidate.path) ?? manifest.defaults),
			declaredLicense: candidate.declaredLicense,
			localDependencies: candidate.localDependencies,
			name: candidate.name,
			path: candidate.path,
		}))
		.sort((left, right) => left.path.localeCompare(right.path));
	const resolvedByPath = new Map(resolved.map((entry) => [entry.path, entry]));
	for (const entry of resolved) {
		for (const dependency of entry.localDependencies) {
			for (const target of dependency.targets) {
				const targetEntry = resolvedByPath.get(target);
				if (!targetEntry) {
					errors.push(
						`${entry.path} depends on unclassified local workspace ${target}`,
					);
				} else if (
					entry.decision !== "private" &&
					targetEntry.decision === "private"
				) {
					// A published workspace whose manifest names a withheld one
					// exports a lockfile that cannot install.
					errors.push(
						`${entry.path} (${entry.decision}) has ${dependency.group} edge to private workspace ${target}; a published workspace may not depend on a withheld one`,
					);
				} else if (
					entry.decision === "public-ecosystem" &&
					dependency.group !== "devDependencies" &&
					targetEntry.licenseClass === "agpl-product"
				) {
					errors.push(
						`${entry.path} (${entry.licenseClass}) has ${dependency.group} edge to AGPL product workspace ${target}; permissive ecosystem packages must not require AGPL product code`,
					);
				}
			}
		}
	}

	const authority = manifest.authority;
	if (authority.productSource !== "public-main") {
		errors.push("product source authority must be public-main");
	}
	if (authority.privateOpsAllowsPersistentProductPatches !== false) {
		errors.push("private operations must forbid persistent product patches");
	}
	for (const required of [
		"product-source",
		"persistent-product-patches",
		"tenant-schema-or-migrations",
		"public-contract-implementations",
		"undisclosed-managed-product-fork",
	]) {
		if (!authority.privateOpsForbidden.includes(required)) {
			errors.push(`private operations missing forbidden class: ${required}`);
		}
	}
	if (
		authority.securityEmbargo.maximumDays > 30 ||
		!authority.securityEmbargo.requiresAuditedIssue ||
		!authority.securityEmbargo.requiresNamedOwner ||
		!authority.securityEmbargo.requiresExpiry ||
		!authority.securityEmbargo.requiresPublicBackportOrDisclosure
	) {
		errors.push(
			"security embargo must be bounded, owned, audited, and settled",
		);
	}
	if (manifest.approvalStatus !== "ratified") {
		warnings.push(
			"license classes are owner-approved but still require counsel",
		);
	}

	return {
		errors: errors.sort(),
		warnings,
		resolved,
		summary: {
			agplProduct: resolved.filter(
				(entry) => entry.licenseClass === "agpl-product",
			).length,
			apacheEcosystem: resolved.filter(
				(entry) => entry.licenseClass === "apache-ecosystem",
			).length,
			mitEcosystem: resolved.filter(
				(entry) => entry.licenseClass === "mit-ecosystem",
			).length,
			private: resolved.filter((entry) => entry.decision === "private").length,
			publicEcosystem: resolved.filter(
				(entry) => entry.decision === "public-ecosystem",
			).length,
			publicProduct: resolved.filter(
				(entry) => entry.decision === "public-product",
			).length,
			workspaces: resolved.length,
		},
	};
}

function gitShow(repositoryRoot: string, ref: string, path: string): string {
	const result = spawnSync("git", ["show", `${ref}:${path}`], {
		cwd: repositoryRoot,
		env: detachedGitEnv(),
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(result.stderr.trim() || `cannot read ${path} at ${ref}`);
	}
	return result.stdout;
}

export function checkPublicSurface(
	repositoryRoot: string,
	ref = "HEAD",
	manifestFromWorkingTree = true,
): PublicSurfaceResult {
	const manifestPath = "scripts/oss/public-surface.json";
	const manifest = JSON.parse(
		manifestFromWorkingTree
			? readFileSync(resolve(repositoryRoot, manifestPath), "utf8")
			: gitShow(repositoryRoot, ref, manifestPath),
	) as PublicSurfaceManifest;
	return validatePublicSurface(
		manifest,
		discoverWorkspaceCandidates(repositoryRoot, ref),
	);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const refIndex = args.indexOf("--ref");
	const ref = refIndex === -1 ? "HEAD" : args[refIndex + 1];
	if (!ref) throw new Error("--ref requires a Git ref");
	const repositoryRoot = resolve(import.meta.dirname, "../..");
	const result = checkPublicSurface(
		repositoryRoot,
		ref,
		!args.includes("--manifest-from-ref"),
	);
	result.errors.push(...licenseMetadataErrors(repositoryRoot, result.resolved));
	console.log(
		JSON.stringify(
			{
				errors: result.errors,
				summary: result.summary,
				warnings: result.warnings,
			},
			null,
			2,
		),
	);
	if (result.errors.length > 0) process.exit(1);
}
