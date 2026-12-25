import { createRouterClient } from "@orpc/server";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import * as procedures from "./mcp-governance-skill-consents";

const mocks = vi.hoisted(() => ({
	latest: vi.fn(),
	membership: vi.fn(),
	run: vi.fn(),
	skill: vi.fn(),
	namespaces: vi.fn(),
}));

vi.mock("@tedix/db/queries/skill-tool-consents", () => ({
	readLatestSkillToolConsent: mocks.latest,
	insertSkillToolConsent: vi.fn(),
	revokeSkillToolConsent: vi.fn(),
	listSkillToolConsents: vi.fn(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", async (load) => ({
	...(await load<object>()),
	getSkillEntry: mocks.skill,
}));
vi.mock("@tedix/db/queries/skill-runs/reports", async (load) => ({
	...(await load<object>()),
	getSkillRun: mocks.run,
}));
vi.mock("@tedix/db/queries/cognitive/skill-mcp-runtime-bindings", () => ({
	resolveSkillMcpNamespaceSlugs: mocks.namespaces,
}));
vi.mock("../org-membership", async (load) => ({
	...(await load<object>()),
	isActiveOwnerOrAdmin: mocks.membership,
}));

const input = {
	organizationId: "org-1",
	runId: "run-1",
	skillId: "skill-1",
	tediId: "tedi-1",
	executionEpoch: 2,
	namespace: "graph",
	method: "write_cypher",
	appSlug: "graph",
	toolId: "write-cypher",
	mountDigest: "a".repeat(64),
};
const workflow = "export async function run() {}";
const manifest = parseCapabilityManifest(`---
capabilities:
  mcp:
    graph: [write_cypher]
  expectedAnnotations:
    destructive: true
---
`);
const receipt = {
	...input,
	id: "00000000-0000-4000-8000-000000000001",
	skillRevision: 4,
	consentedBy: "owner-1",
	consentedAt: "2026-01-01T00:00:00.000Z",
	expiresAt: "2099-01-02T00:00:00.000Z",
	revokedAt: null,
	accountRevisionDigest: "b".repeat(64),
};

function client() {
	return createRouterClient(procedures, {
		context: {
			authType: "service-binding",
			organizationId: "org-1",
			db: {},
			env: { ENVIRONMENT: "development" },
			headers: new Headers({ "X-Service-Binding": "true" }),
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as BaseContext,
	});
}

beforeEach(async () => {
	vi.clearAllMocks();
	const workflowSha256 = await sha256Hex(workflow);
	mocks.latest.mockResolvedValue({ ...receipt, workflowSha256 });
	mocks.membership.mockResolvedValue(true);
	mocks.skill.mockResolvedValue({
		revision: 4,
		lifecycleState: "active",
		files: { "scripts/workflow.ts": workflow },
	});
	mocks.run.mockResolvedValue({
		...input,
		id: input.runId,
		skillRevision: 4,
		workflowSourceHash: workflowSha256,
		capabilityManifest: manifest,
		status: "running",
	});
	mocks.namespaces.mockResolvedValue({ namespaceToSlug: { graph: "graph" } });
});

describe("skill tool consent resolution", () => {
	it("pins the live workflow, mount and tenant and refuses the next check after revocation", async () => {
		const { resolveSkillToolConsent: resolve } = client();
		await expect(resolve(input)).resolves.toMatchObject({
			accountRevisionDigest: receipt.accountRevisionDigest,
			consent: { id: receipt.id, consentedBy: "owner-1", skillRevision: 4 },
		});
		await expect(
			resolve({ ...input, mountDigest: null }),
		).resolves.not.toHaveProperty("accountRevisionDigest");
		await expect(
			resolve({ ...input, organizationId: "org-2" }),
		).rejects.toThrow(/organization/);
		mocks.latest.mockResolvedValue({
			...receipt,
			workflowSha256: await sha256Hex(workflow),
			revokedAt: "2026-01-01T01:00:00.000Z",
		});
		await expect(resolve(input)).resolves.not.toHaveProperty(
			"accountRevisionDigest",
		);
	});

	it("invalidates even a currently executing run when the skill changes", async () => {
		mocks.skill.mockResolvedValue({
			revision: 5,
			lifecycleState: "active",
			files: { "scripts/workflow.ts": workflow },
		});
		await expect(
			client().resolveSkillToolConsent(input),
		).resolves.not.toHaveProperty("accountRevisionDigest");
	});

	it("keeps all consent management operations behind human authorization", async () => {
		const {
			issueSkillToolConsent,
			listSkillToolConsents,
			revokeSkillToolConsent,
		} = client();
		for (const denied of [
			() => issueSkillToolConsent(receipt),
			() => listSkillToolConsents({ skillId: receipt.skillId }),
			() => revokeSkillToolConsent({ id: receipt.id }),
		]) {
			await expect(denied()).rejects.toThrow();
		}
		expect(mocks.membership).not.toHaveBeenCalled();
	});
});
