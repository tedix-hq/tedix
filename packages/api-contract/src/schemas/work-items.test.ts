import { describe, expect, it } from "vite-plus/test";
import { AttachWorkItemSourceInputSchema } from "./work-item-sources";
import {
	CreateWorkItemInputSchema,
	UpdateWorkItemInputSchema,
} from "./work-item-input";
import {
	WorkAttemptRepositoryRequestSchema,
	WorkAttemptRepositorySchema,
	WorkAttemptRepositoryLifecycleSchema,
} from "@tedix/api-contract/schemas/work-attempts";

describe("Work Attempt Artifacts repository", () => {
	it("rejects token material and malformed repository names", () => {
		expect(() =>
			WorkAttemptRepositoryRequestSchema.parse({
				mode: "fork",
				sourceRepositoryName: "owner/repo",
			}),
		).toThrow();
		expect(() =>
			WorkAttemptRepositorySchema.parse({
				version: 1,
				provider: "cloudflare_artifacts",
				status: "unavailable",
				mode: "create",
				repositoryName: "repo",
				repositoryId: null,
				remote: null,
				defaultBranch: null,
				sourceRepositoryName: null,
				sourceRef: null,
				baseRevision: null,
				workItemId: "22222222-2222-4222-8222-222222222222",
				workItemVersion: 1,
				admissionSpecRevision: "spec",
				admissionId: "33333333-3333-4333-8333-333333333333",
				attemptId: "11111111-1111-4111-8111-111111111111",
				observedAt: "2026-10-01T00:00:00.000Z",
				reason: "disabled",
				token: "must-not-cross-the-api",
			}),
		).toThrow();
	});

	it("rejects a merged repository without a commit SHA", () => {
		const lifecycle = WorkAttemptRepositoryLifecycleSchema.parse({
			version: 1,
			headRevision: "b".repeat(40),
			review: {
				status: "approved",
				evidenceRef: "https://github.com/tedix-hq/tedix/pull/42",
				reviewedAt: "2026-10-01T01:00:00.000Z",
			},
			merge: {
				status: "merged",
				canonicalLedger: "github_main",
				repository: "tedix-hq/tedix",
				commitSha: "c".repeat(40),
				mergedAt: "2026-10-01T01:05:00.000Z",
			},
			deployment: {
				status: "deployed",
				surface: "api",
				revision: "version-1",
				evidenceRef: "https://api.tedix.tech/health",
				observedAt: "2026-10-01T01:10:00.000Z",
			},
		});
		expect(() =>
			WorkAttemptRepositoryLifecycleSchema.parse({
				...lifecycle,
				merge: { ...lifecycle.merge, commitSha: null },
			}),
		).toThrow();
	});
});

it("rejects invalid source URLs and oversized serialized metadata independently", () => {
	const base = AttachWorkItemSourceInputSchema.parse({
		workItemId: "22222222-2222-4222-8222-222222222222",
		provider: "github",
		externalId: "issue-1",
	});
	const source = AttachWorkItemSourceInputSchema.parse({
		...base,
		externalUrl: "https://example.com/issues/1",
		metadata: { labels: ["a"], n: 1 },
	});
	expect(
		AttachWorkItemSourceInputSchema.safeParse({
			...source,
			externalUrl: "not a url",
		}).success,
	).toBe(false);
	expect(
		AttachWorkItemSourceInputSchema.safeParse({
			...source,
			metadata: { blob: "x".repeat(16_384) },
		}).success,
	).toBe(false);
});

it.each([
	["create", CreateWorkItemInputSchema, { title: "t" }],
	[
		"update",
		UpdateWorkItemInputSchema,
		{ id: "22222222-2222-4222-8222-222222222222" },
	],
] as const)(
	"bounds Work Item provenance and metadata on %s",
	(_, schema, input) => {
		const valid = schema.parse({
			...input,
			provenance: { source: "cli" },
			metadata: { requiredCapabilities: ["browser"], note: "ok" },
		});
		const big = { blob: "x".repeat(40_000) };
		expect(schema.safeParse({ ...valid, provenance: big }).success).toBe(false);
		expect(schema.safeParse({ ...valid, metadata: big }).success).toBe(false);
	},
);
