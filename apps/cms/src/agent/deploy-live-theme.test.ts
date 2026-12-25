import { expect, it, vi } from "vite-plus/test";

const bundles = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@tedix/provisioning/cms", async (original) => ({
	...(await original<object>()),
	listTenantBundleVersions: bundles.list,
}));
vi.mock("@tedix/db/core-store/scope", () => ({ coreQueryDb: () => ({}) }));

import { readThemeCommitRelease } from "./deploy-live-theme";

const hash = (n: number) => n.toString(16).padStart(40, "0");

it("reports a theme commit live only while the active version contains it", async () => {
	const receipt = {
		status: "complete",
		startedAt: "2026-12-25T08:50:00.000Z",
		seed: { committed: true, commit: hash(1) },
	};
	// Newest first, longer than one log page.
	const history = Array.from({ length: 150 }, (_, n) => hash(150 - n));
	const env = {
		SITE_BUILDER_STORAGE: {
			get: async (key: string) =>
				key === "themes/artifact-commit-status/acme/tac-1.json"
					? { json: async () => receipt }
					: null,
		},
		ARTIFACTS: {
			get: async () => ({
				log: async (input: { ref: string; limit: number; offset: number }) =>
					history
						.slice(history.indexOf(input.ref))
						.slice(input.offset, input.offset + input.limit)
						.map((commit) => ({ hash: commit })),
			}),
		},
	} as never;
	const serve = (value: string) =>
		bundles.list.mockResolvedValue([
			{
				version: 1,
				isActive: false,
				sourceRevision: { kind: "artifacts_commit", value: hash(1) },
			},
			{
				version: 2,
				isActive: true,
				sourceRevision: { kind: "artifacts_commit", value },
			},
		]);
	const committed = { commit: hash(1), committedAt: receipt.startedAt };

	serve(hash(150));
	expect(await readThemeCommitRelease(env, "acme", "tac-1")).toEqual({
		receipt: committed,
		activeVersion: 2,
	});
	// A rollback to a version from before the commit takes it off the site.
	receipt.seed.commit = hash(2);
	serve(hash(1));
	expect(await readThemeCommitRelease(env, "acme", "tac-1")).toEqual({
		receipt: { ...committed, commit: hash(2) },
		activeVersion: null,
	});
	expect(await readThemeCommitRelease(env, "other", "tac-1")).toEqual({
		receipt: null,
		activeVersion: null,
	});
});
