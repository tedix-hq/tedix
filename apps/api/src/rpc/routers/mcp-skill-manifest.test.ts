import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { skillMcpProxyIncludesSource } from "@tedix/db/queries/cognitive/skill-mcp-proxy-sources";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { BaseContext } from "../orpc";
import { mcpGovernanceContractRouter } from "./mcp-governance";

vi.mock("@tedix/db/queries/skill-runs/reports", () => ({
	getSkillRun: vi.fn(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: vi.fn(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-mcp-proxy-sources", () => ({
	skillMcpProxyIncludesSource: vi.fn(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-mcp-runtime-bindings", () => ({
	resolveSkillMcpNamespaceSlugs: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: vi.fn(),
}));

const input = {
	organizationId: "org-example",
	runId: "run-1",
	skillId: "skill-1",
	tediId: "tedi-1",
	executionEpoch: 2,
	method: "run_tedi_turn",
	targetTediId: "tedi-1",
};
const manifest = parseCapabilityManifest(`---
capabilities:
  mcp:
    tedi: [run_tedi_turn]
    firecrawl: [firecrawl_agent]
    lead: [run_tedi_turn]
    tedix: [run_tedi_turn]
---
`);
const run = {
	skillId: "skill-1",
	tediId: "tedi-1",
	executionEpoch: 2,
	status: "running",
	skillRevision: 40,
	capabilityManifest: manifest,
};
const skill = { id: "skill-1", revision: 41, lifecycleState: "active" };
const approved = { approved: true, skillId: "skill-1", revision: 40 };
const denied = { approved: false };
const proxyCall = {
	...input,
	targetTediId: undefined,
	method: "firecrawl_agent",
	sourceAppSlug: "crawler-base",
};
const leadTurn = { ...input, namespace: "lead", targetTediId: "tedi-lead" };

function client(authType = "service-binding") {
	return createRouterClient(mcpGovernanceContractRouter, {
		context: {
			authType,
			db: {},
			env: { ENVIRONMENT: "development" },
			headers: new Headers(
				authType === "service-binding" ? { "X-Service-Binding": "true" } : {},
			),
			url: new URL("https://api/rpc/mcpGovernance"),
		} as BaseContext,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(skillMcpProxyIncludesSource).mockResolvedValue(false);
	vi.mocked(getSkillRun).mockResolvedValue(run as never);
	vi.mocked(getSkillEntry).mockResolvedValue(skill as never);
	vi.mocked(resolveSkillMcpNamespaceSlugs).mockResolvedValue({
		namespaceToSlug: { firecrawl: "crawler-example", tedix: "tedix" },
		backfill: {},
		repair: {},
	});
});

describe("workflow manifest authorization", () => {
	it.each(["active", "proven", "crystallized"])(
		"approves declared owning-tedi calls at the pinned revision for %s skills",
		async (lifecycleState) => {
			vi.mocked(getSkillEntry).mockResolvedValue({
				...skill,
				lifecycleState,
			} as never);
			await expect(
				client().resolveSkillManifestAuthorization(input),
			).resolves.toEqual(approved);
		},
	);

	it("authorizes only the reason bridge's owning-tedi turn for a paused instructions skill", async () => {
		const capabilityManifest = parseCapabilityManifest(`---
capabilities:
  schedule:
    cron: "0 8 * * 1"
    enabled: false
    executionKind: inference
    followInstructions: true
---
Sum 30, 12 and 5 and report the difference from 50.`);
		expect(capabilityManifest).toMatchObject({
			mcp: {},
			reason: { enabled: true, maxCalls: 1 },
		});
		vi.mocked(getSkillRun).mockResolvedValue({
			...run,
			capabilityManifest,
		} as never);
		const resolve = client().resolveSkillManifestAuthorization;
		const turn = { ...input, reasonTurn: true as const };
		await expect(resolve(turn)).resolves.toEqual(approved);
		for (const patch of [
			{ reasonTurn: undefined },
			{ targetTediId: "other" },
			{ tediId: "other" },
			{ method: "messages_send" },
			{ executionEpoch: 1 },
		])
			await expect(resolve({ ...turn, ...patch })).resolves.toEqual(denied);
	});

	describe("draft certification", () => {
		const certificationRun = {
			...run,
			certification: true,
			createdBy: "user:owner",
		};
		const appCall = { ...proxyCall, sourceAppSlug: "crawler-example" };

		beforeEach(() => {
			vi.mocked(getSkillEntry).mockResolvedValue({
				...skill,
				revision: 40,
				lifecycleState: "draft",
			} as never);
		});

		it("allows a current human certification to use only declared tools", async () => {
			vi.mocked(getSkillRun).mockResolvedValue(certificationRun as never);
			const { resolveSkillManifestAuthorization } = client();
			await expect(resolveSkillManifestAuthorization(appCall)).resolves.toEqual(
				approved,
			);
			await expect(
				resolveSkillManifestAuthorization({
					...appCall,
					method: "messages_send",
				}),
			).resolves.toEqual(denied);
		});

		it.each([
			["without certification", { certification: false }],
			["created by an agent", { createdBy: "agent:executor" }],
			["pinned to an older revision", { skillRevision: 39 }],
		])("denies a draft run %s", async (_label, patch) => {
			vi.mocked(getSkillRun).mockResolvedValue({
				...certificationRun,
				...patch,
			} as never);
			await expect(
				client().resolveSkillManifestAuthorization(appCall),
			).resolves.toEqual({ approved: false, denialReason: "skill_draft" });
		});
	});

	it("authorizes a declared provider inherited from a bound proxy, never an undeclared method", async () => {
		vi.mocked(skillMcpProxyIncludesSource).mockResolvedValue(true);
		await expect(
			client().resolveSkillManifestAuthorization(proxyCall),
		).resolves.toEqual(approved);
		expect(skillMcpProxyIncludesSource).toHaveBeenCalledWith(
			expect.anything(),
			{
				organizationId: "org-example",
				appSlug: "crawler-example",
				sourceAppSlug: "crawler-base",
			},
		);
		await expect(
			client().resolveSkillManifestAuthorization({
				...proxyCall,
				method: "delete_everything",
			}),
		).resolves.toEqual(denied);
	});

	// The scheduled-run integration suite also checks caller tedi and epoch.
	it.each([
		{ skillId: "forged" },
		{ status: "completed" },
		{ status: "paused" },
		{ workflowRetiredAt: "2026-10-21" },
		{ skillRevision: null },
		{ capabilityManifest: {} },
	])("refuses mismatched, terminal or malformed run: %j", async (patch) => {
		vi.mocked(getSkillRun).mockResolvedValue({ ...run, ...patch } as never);
		await expect(
			client().resolveSkillManifestAuthorization(input),
		).resolves.toEqual(denied);
	});

	it.each(["stale", "archived"])(
		"refuses %s skills",
		async (lifecycleState) => {
			vi.mocked(getSkillEntry).mockResolvedValue({
				...skill,
				lifecycleState,
			} as never);
			await expect(
				client().resolveSkillManifestAuthorization(input),
			).resolves.toEqual(denied);
		},
	);

	it("rejects a non-service caller", async () => {
		await expect(
			client("user").resolveSkillManifestAuthorization(input),
		).rejects.toThrow();
	});

	describe("named tedi calls", () => {
		const lead = { id: "tedi-lead", retiredAt: null };

		beforeEach(() => {
			vi.mocked(getTediByIdForOrganization).mockImplementation(
				async (_db, id, orgId) =>
					id === lead.id && orgId === input.organizationId
						? (lead as never)
						: undefined,
			);
		});

		it("approves a declared turn only in the named tedi's organization", async () => {
			await expect(
				client().resolveSkillManifestAuthorization(leadTurn),
			).resolves.toEqual(approved);
			await expect(
				client().resolveSkillManifestAuthorization({
					...leadTurn,
					organizationId: "other-org",
				}),
			).resolves.toEqual(denied);
		});

		it.each([
			["an undeclared namespace", { namespace: "finance" }],
			["the owning-tedi namespace", { namespace: "tedi" }],
			["an app namespace", { namespace: "tedix" }],
			["an undeclared method", { method: "messages_send" }],
		])("refuses %s for another tedi", async (_label, patch) => {
			await expect(
				client().resolveSkillManifestAuthorization({ ...leadTurn, ...patch }),
			).resolves.toEqual(denied);
		});

		it("refuses a retired named tedi", async () => {
			vi.mocked(getTediByIdForOrganization).mockResolvedValue({
				...lead,
				retiredAt: "2026-10-01",
			} as never);
			await expect(
				client().resolveSkillManifestAuthorization(leadTurn),
			).resolves.toEqual(denied);
		});
	});
});
