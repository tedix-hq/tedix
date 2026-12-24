import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { publicWorkspaceRoots, validatePublicSurface } from "./public-surface";
import type {
	PublicSurfaceManifest,
	WorkspaceCandidate,
} from "./public-surface-discovery";

const manifest: PublicSurfaceManifest = JSON.parse(
	readFileSync(new URL("./public-surface.json", import.meta.url), "utf8"),
);
const library: WorkspaceCandidate = {
	declaredLicense: "AGPL-3.0-only",
	localDependencies: [],
	name: "@example/library",
	path: "packages/example-library",
};

describe("public workspace surface", () => {
	test("fails closed when a new workspace has no explicit classification", () => {
		const result = validatePublicSurface({ ...manifest, overrides: [] }, [
			library,
		]);
		expect(result.errors).toHaveLength(1);
		expect(publicWorkspaceRoots(result)).toEqual([]);
	});

	test("rejects a published workspace that depends on a withheld one", () => {
		const app: WorkspaceCandidate = {
			declaredLicense: "AGPL-3.0-only",
			localDependencies: [
				{
					group: "dependencies",
					name: "@example/library",
					specifier: "workspace:*",
					targets: [library.path],
				},
			],
			name: "@example/app",
			path: "apps/example-app",
		};
		const classification = {
			decision: "public-product",
			licenseClass: "agpl-product",
		} as const;
		const appClassification = { ...classification, path: app.path };
		const libraryClassification = { ...classification, path: library.path };
		const candidates = [app, library];

		const published = validatePublicSurface(
			{ ...manifest, overrides: [appClassification, libraryClassification] },
			candidates,
		);
		const withheld = validatePublicSurface(
			{
				...manifest,
				overrides: [
					appClassification,
					{ ...libraryClassification, decision: "private" },
				],
			},
			candidates,
		);

		expect(published.errors).toEqual([]);
		expect(withheld.errors).toHaveLength(1);
	});
});
