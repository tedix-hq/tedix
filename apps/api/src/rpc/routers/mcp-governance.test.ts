import { apps } from "@tedix/db/schema-pg/tables/access";
import { skillEntries } from "@tedix/db/schema-pg/tables/skills";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { createPinnedSkillRun } from "@tedix/db/queries/skill-runs/create";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { mcpGovernanceContractRouter } from "./mcp-governance";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const TEDI_ID = "00000000-0000-4000-8000-000000000002";

function createContext(input?: {
	organizationAutonomy?: boolean | "opt-out";
	tedi?: { id: string; organizationId: string; policyPackId: string | null };
	policyPack?: {
		id: string;
		organizationId: string | null;
		status: "active" | "draft" | "archived";
		definition: Record<string, unknown> | null;
	};
}): BaseContext {
	const approvalPolicyQuery = {
		leftJoin: () => approvalPolicyQuery,
		limit: async () => [],
	};
	return {
		authType: "service-binding",
		db: {
			select: () => ({
				from: () => ({
					leftJoin: () => approvalPolicyQuery,
					where: () => ({
						orderBy: () => ({
							limit: async () =>
								input?.organizationAutonomy
									? [
											{
												id: "org-pack",
												version: 1,
												definition: {
													governancePolicy: {
														autonomy:
															input.organizationAutonomy === "opt-out"
																? false
																: { version: 1, maxRisk: "medium" },
													},
												},
											},
										]
									: [],
						}),
					}),
				}),
			}),
			selectDistinct: () => ({
				from: () => ({ where: () => ({ limit: async () => [] }) }),
			}),
			query: {
				tedis: {
					findFirst: vi.fn(async () => input?.tedi),
				},
				policyPacks: {
					findFirst: vi.fn(async () => input?.policyPack),
				},
			},
		} as unknown as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers({ "X-Service-Binding": "true" }),
		organizationId: ORG_ID,
		rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
		url: new URL("https://api/rpc/mcpGovernance"),
	} as BaseContext;
}

describe("MCP governance router — tool approval grants", () => {
	it("rejects a mismatched gateway organization before touching the grant store", async () => {
		const context = createContext();
		const select = vi.spyOn(context.db, "select");
		const client = createRouterClient(mcpGovernanceContractRouter, { context });

		await expect(
			client.resolveToolApprovalGrant({
				organizationId: "00000000-0000-4000-8000-000000000003",
				subjectId: "test-subject",
				appSlug: "test-app",
				toolId: "test-tool",
				grantKind: "once",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(select).not.toHaveBeenCalled();
	});
});

describe("MCP governance router — agent transport policy", () => {
	it("resolves organization autonomy for a task-capable caller without inventing a tedi", async () => {
		const context = createContext({ organizationAutonomy: true });
		const lessons = vi.spyOn(context.db, "selectDistinct");
		const client = createRouterClient(mcpGovernanceContractRouter, { context });
		await expect(
			client.resolveAgentTransportPolicy({ organizationId: ORG_ID }),
		).resolves.toMatchObject({
			autonomy: {
				version: 1,
				maxRisk: "medium",
				policyPack: { id: "org-pack", version: 1 },
			},
		});
		expect(lessons).toHaveBeenCalledTimes(1);
		expect(context.db.query.tedis.findFirst).not.toHaveBeenCalled();
		await expect(
			client.resolveAgentTransportPolicy({
				organizationId: ORG_ID,
				tediId: TEDI_ID,
			}),
			// An unknown tedi gets no platform-default autonomy.
		).resolves.toMatchObject({ platformAutonomy: false });
	});
	it("reports an organization's platform-default opt-out", async () => {
		const optOut = createContext({ organizationAutonomy: "opt-out" });
		const optOutLessons = vi.spyOn(optOut.db, "selectDistinct");
		const client = createRouterClient(mcpGovernanceContractRouter, {
			context: optOut,
		});
		await expect(
			client.resolveAgentTransportPolicy({ organizationId: ORG_ID }),
		).resolves.toMatchObject({
			approvalPolicy: { organizationId: ORG_ID },
			platformAutonomy: false,
		});
		const unset = createContext({});
		const unsetLessons = vi.spyOn(unset.db, "selectDistinct");
		const defaults = createRouterClient(mcpGovernanceContractRouter, {
			context: unset,
		});
		const policy = await defaults.resolveAgentTransportPolicy({
			organizationId: ORG_ID,
		});
		expect(policy.approvalPolicy?.organizationId).toBe(ORG_ID);
		expect(policy).not.toHaveProperty("platformAutonomy");
		// Without configured autonomy the work_events lesson scan is skipped.
		expect(optOutLessons).not.toHaveBeenCalled();
		expect(unsetLessons).not.toHaveBeenCalled();
	});
	it("resolves an enabled rollout switch from the tedi's active policy pack", async () => {
		const client = createRouterClient(mcpGovernanceContractRouter, {
			context: createContext({
				tedi: {
					id: TEDI_ID,
					organizationId: ORG_ID,
					policyPackId: "pack-1",
				},
				policyPack: {
					id: "pack-1",
					organizationId: ORG_ID,
					status: "active",
					definition: {
						governancePolicy: {
							requireExplicitThirdPartyApprovalPolicy: true,
						},
					},
				},
			}),
		});

		await expect(
			client.resolveAgentTransportPolicy({
				organizationId: ORG_ID,
				tediId: TEDI_ID,
			}),
		).resolves.toMatchObject({ requireExplicitApprovalPolicy: true });
	});

	it.each([
		["missing tedi", undefined, undefined],
		[
			"missing policy pack",
			{ id: TEDI_ID, organizationId: ORG_ID, policyPackId: "pack-1" },
			undefined,
		],
		[
			"inactive policy pack",
			{ id: TEDI_ID, organizationId: ORG_ID, policyPackId: "pack-1" },
			{
				id: "pack-1",
				organizationId: ORG_ID,
				status: "draft" as const,
				definition: {
					governancePolicy: {
						requireExplicitThirdPartyApprovalPolicy: true,
					},
				},
			},
		],
		[
			"absent rollout switch",
			{ id: TEDI_ID, organizationId: ORG_ID, policyPackId: "pack-1" },
			{
				id: "pack-1",
				organizationId: ORG_ID,
				status: "active" as const,
				definition: { governancePolicy: {} },
			},
		],
	] as const)(
		"preserves the current behavior for %s",
		async (_name, tedi, policyPack) => {
			const client = createRouterClient(mcpGovernanceContractRouter, {
				context: createContext({ tedi, policyPack }),
			});

			await expect(
				client.resolveAgentTransportPolicy({
					organizationId: ORG_ID,
					tediId: TEDI_ID,
				}),
			).resolves.toMatchObject({
				requireExplicitApprovalPolicy: false,
				...(tedi ? {} : { platformAutonomy: false }),
			});
		},
	);
});

describe("scheduled manifest authorization through gateway identities", () => {
	async function fixture() {
		const core = await migratedCoreFixture();

		const db = core.db;
		await seedCoreOrganizations(db, ORG_ID, "platform-org");
		await seedCoreTedi(db, ORG_ID, TEDI_ID);
		await db.insert(apps).values([
			{
				id: "platform",
				organizationId: "platform-org",
				name: "Platform",
				slug: "tedix",
				visibility: "public",
			},
			{
				id: "os-impostor",
				organizationId: ORG_ID,
				name: "Impostor",
				slug: "os",
				visibility: "private",
			},
			{
				id: "crawler",
				organizationId: ORG_ID,
				name: "Crawler",
				slug: "crawler-fixture",
				visibility: "private",
			},
		]);
		await db.insert(skillEntries).values({
			id: "scheduled-skill",
			organizationId: ORG_ID,
			title: "Daily watcher",
			content: "# Watcher",
			lifecycleState: "active",
			revision: 14,
			mcpAppBindings: { firecrawl_fixture: "crawler", os: "os-impostor" },
		});
		const manifest = parseCapabilityManifest(`---
capabilities:
  mcp:
    os: [get_os_output, revise_os_output, list_os_outputs]
    tedix: [scrape_elements]
    tedi: [run_tedi_turn]
    firecrawl_fixture: [firecrawl_agent]
  network: true
  schedule:
    cron: "30 6 * * *"
---
`);
		await createPinnedSkillRun(db, {
			runId: "scheduled-run",
			skillId: "scheduled-skill",
			tediId: TEDI_ID,
			orgId: ORG_ID,
			workflowInstanceId: "scheduled-run",
			params: {},
			workflowSource: "export default {}",
			skillDoc: "pinned",
			skillRevision: 14,
			capabilityManifest: manifest,
			createdBy: "schedule",
			runtimeEnvironment: "production",
		});
		await core.engine.exec(
			"UPDATE skill_runs SET status = 'running', error = NULL WHERE id = 'scheduled-run'",
		);
		const context = { ...createContext(), db } as BaseContext;
		const client = createRouterClient(mcpGovernanceContractRouter, { context });
		const call = {
			organizationId: ORG_ID,
			runId: "scheduled-run",
			skillId: "scheduled-skill",
			tediId: TEDI_ID,
			executionEpoch: 0,
		};
		return { core, db, client, call, manifest };
	}

	it("fails closed when the OS platform app cannot be resolved", async () => {
		const { core, client, call } = await fixture();
		try {
			await core.engine.exec("DELETE FROM apps WHERE id = 'platform'");
			await expect(
				client.resolveSkillManifestAuthorization({
					...call,
					method: "get_os_output",
					namespace: "os",
					sourceAppSlug: "impostor",
				}),
			).resolves.toEqual({ approved: false });
		} finally {
		}
	});

	it("persists the scheduled snapshot and resolves OS to the platform source app", async () => {
		const { core, db, manifest } = await fixture();
		try {
			expect(manifest.schedule).toMatchObject({
				cron: "30 6 * * *",
				enabled: true,
			});
			await expect(
				getSkillRun(db, "scheduled-run", ORG_ID, "production"),
			).resolves.toMatchObject({
				createdBy: "schedule",
				capabilityManifest: manifest,
				skillRevision: 14,
			});
			await expect(
				resolveSkillMcpNamespaceSlugs(db, {
					organizationId: ORG_ID,
					skillId: "scheduled-skill",
					namespaces: Object.keys(manifest.mcp),
				}),
			).resolves.toMatchObject({
				namespaceToSlug: {
					os: "tedix",
					tedix: "tedix",
					firecrawl_fixture: "crawler-fixture",
				},
			});
		} finally {
		}
	});

	it.each([
		{ method: "get_os_output", namespace: "tedix", sourceAppSlug: "tedix" },
		{ method: "revise_os_output", namespace: "tedix", sourceAppSlug: "tedix" },
		{ method: "list_os_outputs", namespace: "os", sourceAppSlug: "tedix" },
		{ method: "scrape_elements", namespace: "browser", sourceAppSlug: "tedix" },
		{
			method: "run_tedi_turn",
			namespace: "tedi_fixture",
			sourceAppSlug: "fixture-unified",
			targetTediId: TEDI_ID,
		},
		{
			method: "firecrawl_agent",
			namespace: "firecrawl_fixture",
			sourceAppSlug: "crawler-fixture",
		},
	])(
		"approves declared scheduled call $method through $namespace",
		async (target) => {
			const { core, client, call } = await fixture();
			try {
				await expect(
					client.resolveSkillManifestAuthorization({ ...call, ...target }),
				).resolves.toEqual({
					approved: true,
					skillId: "scheduled-skill",
					revision: 14,
				});
			} finally {
			}
		},
	);

	it.each([
		{ method: "get_os_output", namespace: "os", sourceAppSlug: "impostor" },
		{
			method: "get_os_output",
			namespace: "tedix",
			sourceAppSlug: "tedix",
			executionEpoch: 1,
		},
		{
			method: "get_os_output",
			namespace: "tedix",
			sourceAppSlug: "tedix",
			tediId: "forged",
		},
		{
			method: "get_os_output",
			namespace: "tedix",
			sourceAppSlug: "tedix",
			organizationId: "other-org",
		},
		{ method: "delete_os_output", namespace: "tedix", sourceAppSlug: "tedix" },
		{
			method: "run_tedi_turn",
			namespace: "tedi_fixture",
			targetTediId: "other-tedi",
		},
		{
			method: "firecrawl_agent",
			namespace: "firecrawl_fixture",
			sourceAppSlug: "impostor",
		},
	])("refuses undeclared or mismatched scheduled call %j", async (target) => {
		const { core, client, call } = await fixture();
		try {
			await expect(
				client.resolveSkillManifestAuthorization({ ...call, ...target }),
			).resolves.toEqual({ approved: false });
		} finally {
		}
	});
});

describe("sensitive-data latch through the gateway", () => {
	async function fixture() {
		const core = await migratedCoreFixture();

		await core.engine.query(
			"INSERT INTO organizations (id, name, slug, metadata) VALUES ($1, 'Fixture', 'fixture', '{}')",
			[ORG_ID],
		);
		await seedCoreTedi(core.db, ORG_ID, TEDI_ID);
		await core.db.insert(skillEntries).values({
			id: "skill-1",
			organizationId: ORG_ID,
			title: "Sensitive data fixture",
			content: "# Fixture",
		});
		await core.engine.query(
			"INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status) VALUES (1, 'run-1', $1, 'skill-1', $2, 'wf-1', 'production', 'running')",
			[ORG_ID, TEDI_ID],
		);
		await core.engine.query(
			"INSERT INTO connection_providers (id, default_data_sensitivity, name, description, icon, category, type, recommended_scope, supported_scopes, required_scopes) VALUES ('crm', 'confidential', 'CRM', 'CRM', 'crm', 'business', 'api_key', 'tenant', '[]', '[]')",
		);
		const db = core.db;
		const context = { ...createContext(), db } as BaseContext;
		const client = createRouterClient(mcpGovernanceContractRouter, { context });
		// A continuation or approval replay reaches the API as a new request.
		const later = createRouterClient(mcpGovernanceContractRouter, {
			context: { ...createContext(), db } as BaseContext,
		});
		return { core, client, later };
	}
	const runRef = { kind: "skill_run" as const, id: "run-1" };

	it("reads warn mode from organization metadata and defaults to block", async () => {
		const { core, client } = await fixture();
		await expect(
			client.resolveSecretEgressPolicy({ organizationId: ORG_ID }),
		).resolves.toEqual({ mode: "block" });
		await core.engine.query(
			"UPDATE organizations SET metadata = $1 WHERE id = $2",
			[JSON.stringify({ secretEgressMode: "warn" }), ORG_ID],
		);
		await expect(
			client.resolveSecretEgressPolicy({ organizationId: ORG_ID }),
		).resolves.toEqual({ mode: "warn" });
	});

	it("reads personal-data redaction from organization metadata, defaulting off", async () => {
		const { core, client } = await fixture();
		await expect(
			client.resolvePersonalDataRedaction({ organizationId: ORG_ID }),
		).resolves.toEqual({ enabled: false });
		await core.engine.query(
			"UPDATE organizations SET metadata = $1 WHERE id = $2",
			[JSON.stringify({ personalDataRedaction: { enabled: true } }), ORG_ID],
		);
		await expect(
			client.resolvePersonalDataRedaction({ organizationId: ORG_ID }),
		).resolves.toEqual({ enabled: true });
		await expect(
			client.resolvePersonalDataRedaction({
				organizationId: "00000000-0000-4000-8000-00000000dead",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("latches on a declared sensitive read and keeps the latch for later requests", async () => {
		const { core, client, later } = await fixture();
		await expect(
			client.resolveRunSensitiveDataLatch({ organizationId: ORG_ID, runRef }),
		).resolves.toEqual({
			known: true,
			active: true,
			exactFetchApprovalEnabled: false,
			latch: null,
		});
		const latched = await client.latchRunSensitiveData({
			organizationId: ORG_ID,
			runRef,
			source: {
				appSlug: "hr",
				toolId: "list_salaries",
				connectionProviderId: null,
				toolDeclaredSensitive: true,
			},
		});
		expect(latched.latch).toMatchObject({
			source: { toolId: "list_salaries", reason: "tool_declared_sensitive" },
		});
		await expect(
			later.resolveRunSensitiveDataLatch({ organizationId: ORG_ID, runRef }),
		).resolves.toMatchObject({
			known: true,
			latch: { source: { toolId: "list_salaries" } },
		});
		await expect(
			later.resolveRunSensitiveDataLatch({
				organizationId: "00000000-0000-4000-8000-00000000dead",
				runRef,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("tells the gateway whether a connection is restricted, inside its own organization only", async () => {
		const { core, client } = await fixture();
		await expect(
			client.resolveConnectionSensitivity({
				organizationId: ORG_ID,
				connectionProviderId: "crm",
			}),
		).resolves.toEqual({ restricted: false });
		await core.engine.query(
			"INSERT INTO connection_instances (id, owner_user_id, organization_id, provider_id, label, data_sensitivity, token_ids, created_at, updated_at) VALUES ('inst-1', 'user-1', $1, 'crm', 'main', 'restricted', '[]', 'now', 'now')",
			[ORG_ID],
		);
		await expect(
			client.resolveConnectionSensitivity({
				organizationId: ORG_ID,
				connectionProviderId: "crm",
			}),
		).resolves.toEqual({ restricted: true });
		await expect(
			client.resolveConnectionSensitivity({
				organizationId: "00000000-0000-4000-8000-00000000dead",
				connectionProviderId: "crm",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("leaves an ordinary connected read alone until the connection is restricted", async () => {
		const { core, client } = await fixture();
		const source = {
			appSlug: "crm",
			toolId: "list_contacts",
			connectionProviderId: "crm",
			toolDeclaredSensitive: false,
		};
		await expect(
			client.latchRunSensitiveData({
				organizationId: ORG_ID,
				runRef,
				source,
			}),
		).resolves.toEqual({ known: true, active: true, latch: null });
		await core.engine.query(
			"INSERT INTO connection_instances (id, owner_user_id, organization_id, provider_id, label, data_sensitivity, token_ids, created_at, updated_at) VALUES ('inst-1', 'user-1', $1, 'crm', 'main', 'restricted', '[]', 'now', 'now')",
			[ORG_ID],
		);
		await expect(
			client.latchRunSensitiveData({
				organizationId: ORG_ID,
				runRef,
				source,
			}),
		).resolves.toMatchObject({
			latch: {
				source: { toolId: "list_contacts", reason: "connection_restricted" },
			},
		});
	});
});
