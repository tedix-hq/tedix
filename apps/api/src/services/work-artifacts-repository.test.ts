import { getWorkAttemptRepositorySource } from "@tedix/db/queries/work-items/attempt-repository";
import type { DbQueryClient } from "@tedix/db/query-client";
import { describe, expect, it, vi } from "vite-plus/test";
import { workAttemptRepositoryDescriptionPrefix } from "./work-artifacts-repository-description";
import { provisionWorkAttemptRepository } from "./work-artifacts-repository-provision";

vi.mock("@tedix/db/queries/work-items/attempt-repository", () => ({
	getWorkAttemptRepositorySource: vi.fn(),
}));

const IDS = {
	workItemId: "22222222-2222-4222-8222-222222222222",
	admissionId: "33333333-3333-4333-8333-333333333333",
	attemptId: "11111111-1111-4111-8111-111111111111",
};

function params(
	overrides: Partial<Parameters<typeof provisionWorkAttemptRepository>[0]> = {},
) {
	return {
		db: {} as DbQueryClient,
		orgId: "org-1",
		artifacts: undefined,
		enabled: true,
		request: { mode: "create" as const },
		...IDS,
		workItemVersion: 4,
		admissionSpecRevision: "spec-4",
		observedAt: "2026-10-01T00:00:00.000Z",
		...overrides,
	};
}

describe("Work Attempt Artifacts repositories", () => {
	it("creates a deterministic repo and discards its initial token", async () => {
		const create = vi.fn().mockResolvedValue({
			id: "repo-1",
			name: `work-22222222-${IDS.attemptId}`,
			remote: "https://example.artifacts.cloudflare.net/git/tedix/repo.git",
			defaultBranch: "main",
			token: "secret-token",
		});
		const get = vi.fn().mockRejectedValue({ code: "NOT_FOUND" });
		const result = await provisionWorkAttemptRepository(
			params({ artifacts: { create, get } }),
		);
		expect(result).toMatchObject({
			status: "ready",
			repositoryId: "repo-1",
			attemptId: IDS.attemptId,
			baseRevision: null,
		});
		expect(result).not.toHaveProperty("token");
		expect(create).toHaveBeenCalledWith(
			`work-22222222-${IDS.attemptId}`,
			expect.objectContaining({ setDefaultBranch: "main" }),
		);
	});

	it("warns with safe diagnostics and returns unavailable when create fails", async () => {
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = Object.assign(
			new Error("private provider message", {
				cause: new TypeError("private cause"),
			}),
			{ code: "ALREADY_EXISTS" },
		);
		const create = vi.fn().mockRejectedValue(error);
		const get = vi.fn().mockRejectedValue({ code: "NOT_FOUND" });

		const result = await provisionWorkAttemptRepository(
			params({ artifacts: { create, get } }),
		);

		expect(result).toMatchObject({
			status: "unavailable",
			reason:
				"Cloudflare Artifacts rejected repository provisioning (ALREADY_EXISTS)",
		});
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			"[work-attempt-repository] provisioning failed",
			{
				repositoryName: `work-22222222-${IDS.attemptId}`,
				mode: "create",
				artifactsCode: "ALREADY_EXISTS",
				exception: { type: "Error", cause: { type: "TypeError" } },
			},
		);
	});

	it("fails closed when disabled or when the source revision moved", async () => {
		const disabled = await provisionWorkAttemptRepository(
			params({ enabled: false }),
		);
		expect(disabled).toMatchObject({
			status: "unavailable",
			reason: "Work Attempt Artifacts repositories are disabled",
		});

		const receipt = {
			version: 1,
			provider: "cloudflare_artifacts",
			status: "ready",
			mode: "create",
			repositoryName: "work-22222222-44444444-4444-4444-8444-444444444444",
			repositoryId: "repo-1",
			remote: "https://example.com/git/source.git",
			defaultBranch: "main",
			sourceRepositoryName: null,
			sourceRef: null,
			baseRevision: null,
			...IDS,
			attemptId: "44444444-4444-4444-8444-444444444444",
			workItemVersion: 4,
			admissionSpecRevision: "spec-4",
			observedAt: "2026-10-01T00:00:00.000Z",
			reason: null,
		};
		vi.mocked(getWorkAttemptRepositorySource).mockResolvedValueOnce({
			id: receipt.attemptId,
			workItemId: receipt.workItemId,
			admissionId: receipt.admissionId,
			metadata: { repository: receipt },
		});
		const source = {
			log: vi.fn().mockResolvedValue([{ hash: "b".repeat(40) }]),
			fork: vi.fn(),
			info: vi.fn().mockResolvedValue({
				id: receipt.repositoryId,
				name: receipt.repositoryName,
				description: workAttemptRepositoryDescriptionPrefix(receipt),
				defaultBranch: "main",
			}),
		};
		const moved = await provisionWorkAttemptRepository(
			params({
				artifacts: {
					create: vi.fn(),
					get: vi
						.fn()
						.mockResolvedValueOnce(source)
						.mockRejectedValueOnce({ code: "NOT_FOUND" }),
				},
				request: {
					mode: "fork",
					sourceRepositoryName: receipt.repositoryName,
					sourceRef: "main",
					expectedBaseRevision: "a".repeat(40),
				},
			}),
		);
		expect(moved).toMatchObject({
			status: "unavailable",
			reason: "Source ref changed before repository provisioning",
		});
		expect(source.fork).not.toHaveBeenCalled();
	});
});
