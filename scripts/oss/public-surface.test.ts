import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	discoverWorkspaceCandidates,
	validatePublicSurface,
} from "./public-surface";

const repositoryRoot = resolve(import.meta.dirname, "../..");

describe("positive public workspace surface", () => {
	test("fails closed when a new workspace has no explicit classification", () => {
		const candidates = discoverWorkspaceCandidates(repositoryRoot);
		const manifest = JSON.parse(
			readFileSync(
				resolve(repositoryRoot, "scripts/oss/public-surface.json"),
				"utf8",
			),
		);
		const addedWorkspace = {
			...candidates[0]!,
			manifestPath: "apps/new-workspace/package.json",
			name: "@tedix/new-workspace",
			path: "apps/new-workspace",
		};
		const result = validatePublicSurface(manifest, [
			...candidates,
			addedWorkspace,
		]);
		expect(result.errors).toContain(
			"workspace requires explicit classification: apps/new-workspace",
		);
		expect(
			result.resolved.find((entry) => entry.path === addedWorkspace.path)
				?.decision,
		).toBe("private");
	});

	test("rejects a published workspace that depends on a withheld one", () => {
		const candidates = discoverWorkspaceCandidates(repositoryRoot);
		const manifest = JSON.parse(
			readFileSync(
				resolve(repositoryRoot, "scripts/oss/public-surface.json"),
				"utf8",
			),
		);
		// apps/api depends on packages/db; withholding the target alone would
		// export a lockfile that cannot install.
		const result = validatePublicSurface(
			{
				...manifest,
				overrides: manifest.overrides.map(
					(override: { path: string; decision: string }) =>
						override.path === "packages/db"
							? { ...override, decision: "private" }
							: override,
				),
			},
			candidates,
		);
		expect(
			result.errors.some((error) =>
				error.includes("may not depend on a withheld one"),
			),
		).toBe(true);
	});
});
