import { createRouterClient } from "@orpc/server";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../../test-context";
import { proposeRepoCommitRoute } from "./execution-proposals";

// D1 parity only. The core proposal cases run on migrated Postgres in
// execution-proposals.test.ts.
vi.mock("./governance-policy", async (original) => ({
	...(await original<typeof import("./governance-policy")>()),
	readOrgGovernancePolicy: async () => ({
		writeTier: { trustedTools: ["repo:repo_commit"] },
	}),
	readSessionWriteAllowlist: async () => ["repo:repo_commit"],
}));

const ORG = "00000000-0000-4000-8000-000000000071";
const SHA = "a".repeat(40);

afterEach(() => vi.unstubAllGlobals());

describe("repo proposal on D1", () => {
	it("persists the auto-approved fingerprint and queues both audit deliveries", async () => {
		using sqlite = createMigratedSqlite({ foreignKeys: false });
		vi.stubGlobal(
			"fetch",
			vi.fn(() => {
				throw new Error("Unexpected external call");
			}),
		);
		const client = createRouterClient(
			{ repo: proposeRepoCommitRoute },
			{
				context: userContext({
					organizationId: ORG,
					permissions: ["tedis:update"],
					headers: { "X-Service-Binding": "true" },
					env: {
						ENVIRONMENT: "test",
						DB: createD1Facade(sqlite),
					} as CloudflareEnv,
				}),
			},
		);
		const fingerprint = "c".repeat(64);
		const result = await client.repo({
			tediId: "tedi-builder",
			orgId: ORG,
			conversationId: "home:test",
			owner: "fictional-team",
			repo: "example",
			baseRef: SHA,
			revisionExpectation: {
				baseSha: SHA,
				targetSha: null,
				exactTreeValidation: {
					version: "v1",
					baseSha: SHA,
					resultTreeSha: "b".repeat(40),
					orderedChangesDigest: "c".repeat(64),
					gateRecipeDigest: "d".repeat(64),
					processId: "repo-check-fixture",
					terminalEvidenceRef:
						"r2://fictional/repo-check-fixture/evidence.json",
					exitCode: 0,
				},
			},
			branch: "feature/widget",
			message: "Add widget",
			openPr: false,
			changeSummary: {
				fileCount: 1,
				addedOrModified: ["src/widget.ts"],
				deleted: [],
				totalBytes: 10,
			},
			executionLedgerId: "execution",
			riskTier: "low",
			changeFingerprint: fingerprint,
		});
		expect(result).toMatchObject({ status: "approved", autoResolved: true });
		const row = sqlite
			.prepare("SELECT status, payload FROM tedi_approval_requests")
			.get() as { status: string; payload: string };
		expect(row.status).toBe("approved");
		expect(JSON.parse(row.payload).changeFingerprint).toBe(fingerprint);
		expect(
			sqlite
				.prepare("SELECT action FROM audit_delivery_outbox ORDER BY rowid")
				.all(),
		).toEqual([
			{ action: "approval.requested" },
			{ action: "approval.approved" },
		]);
	});
});
