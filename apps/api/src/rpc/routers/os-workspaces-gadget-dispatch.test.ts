/**
 * Tedix OS workspace-domain router: tenant binding, creator accountability,
 * revision optimistic concurrency surfacing, and the blueprint publish gate —
 * exercised end to end against a real D1 facade (`createD1Facade` rejects the
 * two Drizzle idioms that break on production D1).
 */

import { createRouterClient } from "@orpc/server";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { createDbClient } from "@tedix/db/client";
import { createDbQueryClient } from "@tedix/db/query-client";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { env as workerEnv } from "cloudflare:workers";
import { retainGadgetExecutionBodies } from "../../services/os-gadget-execution-body-store";
import { listApprovalRequests } from "@tedix/db/queries/approval-reads";
import { recordRunArtifact } from "@tedix/db/queries/artifact-writes";
import * as personalDelegations from "@tedix/db/queries/personal-resource-delegations";
import * as osWorkspaceResources from "@tedix/db/queries/os-workspaces/resources";
import * as delegationRun from "../../services/personal-resource-delegation-run";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
// The same digest the export path records, so a lineage assertion compares
// against the real producer rather than a hand-copied constant.
import {
	failOsGadgetApprovalDispatch,
	settleOsGadgetApproval,
} from "../../services/os-gadget-approval-settlement";
import { authorizeGadgetInference } from "../../services/os-gadget-execution-preflight";
import { osWorkspacesContractRouter } from "./os-workspaces";

import { createEnv, userContext } from "./__tests__/os-workspaces-env";

// Governed-dispatch collaborators. The paths a receipt records (preflight,
// budget, approvals, skill lookup, tedi ownership) are mocked per test; the
// receipt store itself stays the real D1 facade.
const mocks = vi.hoisted(() => ({
	authorizeRuntimeBudget: vi.fn(),
	createApprovalRequest: vi.fn(),
	getApprovalRequestById: vi.fn(),
	getOrganizationRunnerPolicy: vi.fn(),
	getPolicyPackBySlugForOrganization: vi.fn(),
	getPublishedModelCatalog: vi.fn(),
	getRuntimeProfileById: vi.fn(),
	getSkillEntryBySlug: vi.fn(),
	resolveConnectionAvailability: vi.fn(),
	getTediById: vi.fn(),
	getTediBySlug: vi.fn(),
	getTediOrganizationId: vi.fn(),
	getWorkItemById: vi.fn(),
	resolveWorkItemExecutionPreflight: vi.fn(),
	authorizeDerivedOutputSources: vi.fn().mockResolvedValue(true),
	ensureWorkspaceTediRole: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../services/os-workspace-tedi-role", () => ({
	ensureWorkspaceTediRole: mocks.ensureWorkspaceTediRole,
}));

vi.mock(
	"../../services/os-derived-resource-access",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../services/os-derived-resource-access")
		>()),
		authorizeDerivedOutputSources: mocks.authorizeDerivedOutputSources,
	}),
);

vi.mock("../../services/work-item-execution-preflight", () => ({
	resolveWorkItemExecutionPreflight: mocks.resolveWorkItemExecutionPreflight,
}));
vi.mock("../../services/connection-availability", () => ({
	resolveConnectionAvailability: mocks.resolveConnectionAvailability,
}));
vi.mock("../../services/runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.authorizeRuntimeBudget,
}));
vi.mock("@tedix/db/queries/model-catalog", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/model-catalog")>()),
	getPublishedModelCatalog: mocks.getPublishedModelCatalog,
}));
vi.mock("@tedix/db/queries/runner-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: mocks.getOrganizationRunnerPolicy,
}));
vi.mock("@tedix/db/queries/cognitive/skill-crud", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/cognitive/skill-crud")
	>()),
	getSkillEntryBySlug: mocks.getSkillEntryBySlug,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: mocks.getTediById,
	getTediBySlug: mocks.getTediBySlug,
	getTediOrganizationId: mocks.getTediOrganizationId,
}));
vi.mock("@tedix/db/queries/approvals", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/approvals")>()),
	createApprovalRequest: mocks.createApprovalRequest,
}));
vi.mock("@tedix/db/queries/approval-reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approval-reads")
	>()),
	getApprovalRequestById: mocks.getApprovalRequestById,
}));
vi.mock(
	"@tedix/db/queries/work-items/work-item-reads",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-reads")
		>()),
		getWorkItemById: mocks.getWorkItemById,
	}),
);
vi.mock(
	"@tedix/db/queries/control-plane/definitions",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/control-plane/definitions")
		>()),
		getRuntimeProfileById: mocks.getRuntimeProfileById,
		getPolicyPackBySlugForOrganization:
			mocks.getPolicyPackBySlugForOrganization,
	}),
);

describe("governed gadget dispatch", () => {
	const TEDI_ID = "3d1a6a2e-8a4f-4b6e-9c1d-0f2e3a4b5c6d";
	const WORK_ITEM_ID = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";

	const SKILL = {
		id: "b4a3c2d1-e0f9-4a8b-9c7d-6e5f4a3b2c1d",
		slug: "inbox-triage",
		revision: 3,
		files: { "scripts/workflow.ts": "export default async () => ({})" },
		content: "# Inbox Triage\n\nGoverned gadget executable.",
	};

	function readyPreflight(
		overrides: Record<string, unknown> = {},
	): Record<string, unknown> {
		return {
			workItemId: WORK_ITEM_ID,
			status: "ready",
			dispatchAllowed: true,
			manifest: null,
			targetTedi: { id: TEDI_ID, slug: "cto", name: "CTO" },
			runtimeProfile: {
				id: "7c6b5a49-3d2e-4f1a-8b9c-0d1e2f3a4b5c",
				slug: "default",
				name: "Default",
				status: "active",
			},
			policyPack: {
				id: "5e4d3c2b-1a09-4f8e-9d7c-6b5a4e3d2c1b",
				slug: "default",
				name: "Default",
				status: "active",
				requiresApproval: false,
			},
			executionRequirement: null,
			decisions: [
				{
					kind: "assignment",
					subject: "cto",
					verdict: "allowed",
					reason: "the capability bundle explicitly selects this tedi",
				},
			],
			blockingReasons: [],
			resolvedAt: "2026-08-15T00:00:00.000Z",
			...overrides,
		};
	}

	/** createEnv + a SKILL_RUNTIME binding that records every /run dispatch body. */
	function governedEnv() {
		const env = createEnv([tediApprovalRequests]);
		Object.assign(env, { APPROVAL_WORKFLOW: { create: vi.fn() } });
		const dispatches: Array<Record<string, unknown>> = [];
		(env as Record<string, unknown>).SKILL_RUNTIME = {
			fetch: async (_url: unknown, init?: { body?: BodyInit }) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<
					string,
					unknown
				>;
				dispatches.push(body);
				return Response.json({
					runId: body.runId,
					workflowInstanceId: `wf-${dispatches.length}`,
					status: "queued",
					executionEpoch: 0,
					deduplicated: dispatches.length > 1,
				});
			},
		};
		return { env, dispatches };
	}

	function governedClient(env: CloudflareEnv) {
		const context = userContext({ env, organizationId: "org-1" });
		(context as Record<string, unknown>).externalAgentSessionId =
			"claude:sess-1";
		return createRouterClient(osWorkspacesContractRouter, { context });
	}

	async function seedRunnableGadget(
		client: ReturnType<typeof governedClient>,
		manifest: Record<string, unknown> = {
			entry: "surface.tsx",
			skillSlug: "inbox-triage",
			capabilities: ["email:read"],
		},
		workspaceName = "Ops",
	) {
		const { workspace } = await client.workspaces.create({
			name: workspaceName,
		});
		const { gadget } = await client.gadgets.create({
			workspaceId: workspace.id,
			name: "Inbox Triage",
		});
		await client.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: manifest as never,
		});
		return { workspaceId: workspace.id, gadgetId: gadget.id };
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getTediOrganizationId.mockResolvedValue("org-1");
		mocks.getTediById.mockResolvedValue({
			id: TEDI_ID,
			organizationId: "org-1",
			runtimeProfileId: "7c6b5a49-3d2e-4f1a-8b9c-0d1e2f3a4b5c",
		});
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		mocks.getRuntimeProfileById.mockResolvedValue({
			config: { modelPolicy: { chatModelRef: "azure-openai/gpt-5.6-terra" } },
		});
		mocks.getPublishedModelCatalog.mockResolvedValue(
			modelCatalogConfig([modelCatalogEntry("azure-openai/platform-chat")]),
		);
		mocks.resolveWorkItemExecutionPreflight.mockResolvedValue(readyPreflight());
		mocks.authorizeRuntimeBudget.mockResolvedValue({
			allowed: true,
			settlementMode: "external",
			attributionVersion: 1,
			reservationId: "resv-1",
			expiresAt: null,
			estimatedCredits: null,
		});
		mocks.getWorkItemById.mockResolvedValue({
			id: WORK_ITEM_ID,
			orgId: "org-1",
		});
		mocks.createApprovalRequest.mockImplementation(
			async (_db: unknown, data: Record<string, unknown>) => ({
				...data,
				status: "pending",
			}),
		);
		mocks.getApprovalRequestById.mockResolvedValue(undefined);
	});

	it.each([
		[null, "gateway", "team/vendor/chat"],
		["profile-without-pin", "openai", "team-chat"],
	])(
		"uses the organization route with runtime profile %s",
		async (runtimeProfileId, provider, model) => {
			const { env } = governedEnv();
			const platformRef = "azure-openai/platform-chat";
			const providers = platformRunnerPolicy.providers;
			if (runtimeProfileId) {
				mocks.getRuntimeProfileById.mockResolvedValueOnce({ config: {} });
			}
			mocks.getPublishedModelCatalog.mockResolvedValueOnce(
				modelCatalogConfig([modelCatalogEntry(platformRef)], {
					defaults: { kernelRouteModelRef: platformRef },
				}),
			);
			mocks.getOrganizationRunnerPolicy.mockResolvedValueOnce({
				providers: {
					...providers,
					"gateway/team": {
						enabled: true,
						kind: "gateway",
						name: "Team gateway",
						gateway: {
							baseUrl: "https://gateway.example.test/v1",
							secretRef: "TEST_GATEWAY_KEY",
						},
						models: { "vendor/chat": {} },
					},
					"key/openai": {
						enabled: true,
						kind: "api_key",
						name: "Team OpenAI",
						apiKey: { vendor: "openai", secretRef: "TEST_OPENAI_KEY" },
						chatProviders: ["openai"],
						models: { "team-chat": {} },
					},
				},
				sourceOrder: ["gateway/team", "key/openai"],
				backgroundModelRef: runtimeProfileId ? "openai/team-chat" : undefined,
			});
			const context = userContext({ env, organizationId: "org-1" });

			await expect(
				authorizeGadgetInference(context, {
					orgId: "org-1",
					tediId: TEDI_ID,
					runtimeProfileId,
					executionId: "execution-1",
				}),
			).resolves.toMatchObject({ allowed: true });
			expect(mocks.getOrganizationRunnerPolicy).toHaveBeenCalledWith(
				context.db,
				"org-1",
			);
			expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledWith(
				expect.objectContaining({
					preflightOnly: true,
					tenantPaid: true,
					request: expect.objectContaining({ provider, model }),
				}),
			);
		},
	);

	it("dispatches the manifest's skill through skill-runtime with the template call shape", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			workItemId: WORK_ITEM_ID,
			input: {
				query: "newest",
				_tedixContext: { token: "caller-controlled" },
			},
			idempotencyKey: "gadget-run-1",
		});

		// The /run body follows skillsRunWorkflow: pinned source, provenance
		// ladder, run identity = the receipt id.
		expect(dispatches).toHaveLength(1);
		expect(dispatches[0]).toMatchObject({
			runId: execution.id,
			createdBy: "user:user-1",
			workItemId: WORK_ITEM_ID,
			idempotencyKey: "gadget-run-1",
			skillId: SKILL.id,
			skillSlug: SKILL.slug,
			skillRevision: SKILL.revision,
			orgId: "org-1",
			tediId: TEDI_ID,
			params: {
				query: "newest",
				_tedixContext: {
					version: 1,
					organizationId: "org-1",
					workspace: { id: seeded.workspaceId, name: "Ops" },
					gadget: {
						id: seeded.gadgetId,
						name: "Inbox Triage",
						revisionId: expect.any(String),
						revision: 1,
					},
					resources: [],
				},
			},
			workflowSource: SKILL.files["scripts/workflow.ts"],
			skillDoc: SKILL.content,
		});
		expect(dispatches[0]).toHaveProperty("capabilityManifest");

		expect(execution).toMatchObject({
			status: "queued",
			grantedCapabilities: ["email:read"],
			policyDecision: {
				allowed: true,
				reasons: [],
				decisions: [expect.objectContaining({ kind: "assignment" })],
			},
			lineage: {
				runId: execution.id,
				workflowInstanceId: "wf-1",
				tediId: TEDI_ID,
				workItemId: WORK_ITEM_ID,
				billingReservationId: "resv-1",
				approvalRequestId: null,
				runtimeEnvironment: "test",
				agentSessionId: "claude:sess-1",
				executionEpoch: 0,
				traceBundleId: null,
			},
		});

		// Budget admission carried the gadget source and the profile's model ref.
		expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledWith(
			expect.objectContaining({
				request: expect.objectContaining({
					source: "gadget",
					provider: "azure-openai",
					model: "gpt-5.6-terra",
					tediId: TEDI_ID,
					estimatedInputTokens: 1,
					estimatedOutputTokens: 4096,
				}),
			}),
		);
		expect(mocks.ensureWorkspaceTediRole).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				workspaceId: seeded.workspaceId,
				tediId: TEDI_ID,
			}),
		);
	});

	it("mints a short-lived attachment only for an export declared by the pinned revision", async () => {
		const { env } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client, {
			entry: "calendar-builder",
			skillSlug: "inbox-triage",
			capabilities: [],
			exports: [
				{
					version: 1,
					id: "calendar",
					label: "Calendar (.ics)",
					artifactPath: "outputs/calendar.json",
					mimeType: "text/calendar",
					extension: "ics",
				},
			],
		});
		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "calendar-export",
		});
		await env.DB.prepare(
			"UPDATE os_gadget_executions SET status = 'completed', completed_at = datetime('now') WHERE id = ?",
		)
			.bind(execution.id)
			.run();
		const exportInput = {
			...seeded,
			executionId: execution.id,
			exportId: "calendar",
		};
		await expect(client.executions.export(exportInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		const db = createDbClient(env.DB);
		await recordRunArtifact(
			db,
			{ organizationId: "org-1" },
			{
				runId: execution.id,
				path: "outputs/calendar.json",
				value: {
					bytesBase64Encoded: btoa("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"),
					mimeType: "text/calendar",
				},
				outcome: "success",
			},
		);

		const exported = await client.executions.export(exportInput);
		expect(exported).toMatchObject({
			descriptor: { id: "calendar", version: 1 },
			fileName: expect.stringMatching(/\.ics$/),
			sizeBytes: 32,
		});
		const url = new URL(exported.url);
		expect(url.pathname).toBe(
			`/skill-media/${execution.id}/outputs/calendar.json`,
		);
		expect(url.searchParams.get("download")).toBe(exported.fileName);
		expect(url.searchParams.get("sig")).toBeTruthy();

		const r2Key = `${execution.id}/bodies/calendar`;
		await recordRunArtifact(
			db,
			{ organizationId: "org-1" },
			{
				runId: execution.id,
				path: "outputs/calendar.json",
				value: null,
				r2Key,
				sizeBytes: 128,
				outcome: "success",
			},
		);
		const get = vi.fn().mockResolvedValue(null);
		(env as Record<string, unknown>).SKILL_ARTIFACTS = { get };
		await expect(client.executions.export(exportInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(get).toHaveBeenCalledWith(r2Key);

		const readBody = vi.fn();
		get.mockResolvedValueOnce({ size: 35 * 1024 * 1024 + 1, text: readBody });
		await expect(client.executions.export(exportInput)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("exceeds the supported download size"),
		});
		expect(readBody).not.toHaveBeenCalled();

		await expect(
			client.executions.export({
				...seeded,
				executionId: execution.id,
				exportId: "undeclared",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("refuses to turn source-derived Gadget bytes into a bearer export", async () => {
		const { env } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client, {
			entry: "calendar-builder",
			skillSlug: "inbox-triage",
			capabilities: [],
			exports: [
				{
					version: 1,
					id: "calendar",
					label: "Calendar (.ics)",
					artifactPath: "outputs/calendar.json",
					mimeType: "text/calendar",
					extension: "ics",
				},
			],
		});
		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "source-derived-export",
		});
		await env.DB.prepare(
			"UPDATE os_gadget_executions SET status = 'completed', resource_access_envelope = ?, completed_at = datetime('now') WHERE id = ?",
		)
			.bind(
				JSON.stringify({
					version: 1,
					sources: [
						{
							workspaceResourceId: "11111111-1111-4111-8111-111111111111",
							workspaceId: seeded.workspaceId,
							providerId: "google",
							resourceType: "calendar",
							providerResourceId: "primary",
							connectionScope: "tenant",
							requiredScopes: ["calendar.read"],
							operations: ["read"],
						},
					],
				}),
				execution.id,
			)
			.run();

		await expect(
			client.executions.export({
				...seeded,
				executionId: execution.id,
				exportId: "calendar",
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("bearer"),
		});
	});

	it("denies a background tedi when a Gadget slot is missing or bound to a personal grant", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(
			client,
			{
				entry: "lead-triage",
				capabilities: [],
				resourceGrants: [{ slot: "customer_repo", operations: ["read"] }],
			},
			"Personal resource run",
		);

		const missing = await client.gadgets.run({ ...seeded, tediId: TEDI_ID });
		expect(missing.execution).toMatchObject({
			status: "denied",
			policyDecision: {
				reasons: ["resource slot customer_repo has no active selection"],
			},
		});

		await client.resources.create({
			workspaceId: seeded.workspaceId,
			selection: {
				providerId: "github",
				connectionScope: "user",
				connectionInstanceId: "00000000-0000-4000-8000-000000000004",
				resourceType: "repository",
				providerResourceId: "tedix-hq/tedix",
				name: "tedix-hq/tedix",
				metadata: {},
			},
		});
		// Manual attachments are intentionally un-slotted. Blueprint binding owns
		// named slots, so a personal object cannot acquire authority by attachment.
		const stillMissing = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "personal-resource-second-attempt",
		});
		expect(stillMissing.execution.status).toBe("denied");
		expect(dispatches).toHaveLength(0);
	});

	it("reads each personal delegation once per dispatch, not once per grant", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(
			client,
			{
				entry: "lead-triage",
				skillSlug: "inbox-triage",
				capabilities: [],
				resourceGrants: [
					{ slot: "repo_a", operations: ["read"] },
					{ slot: "repo_b", operations: ["read"] },
					{ slot: "repo_c", operations: ["read"] },
				],
			},
			"Personal delegation reads",
		);
		const connectionInstanceId = "00000000-0000-4000-8000-000000000004";
		const resourceIds = [1, 2, 3].map(
			(n) => `20000000-0000-4000-8000-00000000000${n}`,
		);
		const delegationIds = [1, 2, 3, 4, 5].map(
			(n) => `30000000-0000-4000-8000-00000000000${n}`,
		);
		const unboundResourceId = "20000000-0000-4000-8000-0000000000ff";
		// Delegations 4 and 5 bind a resource that no grant declares.
		const rows = new Map(
			delegationIds.map((id, index) => [
				id,
				{
					id,
					organizationId: "org-1",
					resourceId: index < 3 ? resourceIds[index] : unboundResourceId,
					workspaceId: seeded.workspaceId,
					tediId: TEDI_ID,
					skillId: SKILL.id,
					ownerUserId: "user-1",
					providerId: "github",
					resourceType: "repository",
					providerResourceId: `repo-${index}`,
					connectionInstanceId,
					requiredScopes: ["read"],
					operations: ["read"],
					toolIds: ["list_repos"],
					revokedAt: null,
				},
			]),
		);
		const resourceSpy = vi
			.spyOn(osWorkspaceResources, "listOsWorkspaceResources")
			.mockResolvedValue(
				resourceIds.map((id, index) => ({
					id,
					workspaceId: seeded.workspaceId,
					organizationId: "org-1",
					slot: `repo_${"abc"[index]}`,
					status: "active",
					connectionScope: "user",
					personalOwnerUserId: "user-1",
					connectionInstanceId,
					providerId: "github",
					resourceType: "repository",
					providerResourceId: `repo-${index}`,
					name: `repo ${index}`,
					requiredScopes: '["read"]',
				})) as never,
			);
		const readSpy = vi
			.spyOn(personalDelegations, "getPersonalResourceDelegation")
			.mockImplementation((async (_db: unknown, { id }: { id: string }) =>
				rows.get(id)) as never);
		const validateSpy = vi
			.spyOn(delegationRun, "validatePersonalRunSources")
			.mockResolvedValue(undefined as never);

		try {
			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
				resourceDelegationIds: delegationIds,
				idempotencyKey: "personal-delegation-reads",
			});

			expect(readSpy).toHaveBeenCalledTimes(delegationIds.length);
			expect(execution.status).toBe("queued");
			expect(dispatches).toHaveLength(1);
			const stored = await env.DB.prepare(
				"SELECT resource_access_envelope AS envelope FROM os_gadget_executions WHERE id = ?",
			)
				.bind(execution.id)
				.first<{ envelope: string }>();
			const sources = JSON.parse(stored!.envelope).sources as Array<{
				delegationId: string;
			}>;
			expect(sources.map((source) => source.delegationId)).toEqual(
				delegationIds.slice(0, 3),
			);
		} finally {
			resourceSpy.mockRestore();
			readSpy.mockRestore();
			validateSpy.mockRestore();
		}
	});

	it("settles a dispatched receipt from run evidence at read time", async () => {
		const { env } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		const request = {
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "settle-1",
			input: { query: "newest" },
		};
		const { execution } = await client.gadgets.run(request);
		expect(execution.status).toBe("queued");

		// The runtime terminated the run; only its skill_runs evidence knows.
		await env.DB.prepare(
			"UPDATE os_gadget_executions SET runtime_environment = 'production' WHERE id = ?",
		)
			.bind(execution.id)
			.run();
		await env.DB.prepare(
			`INSERT INTO skill_runs (
				id, organization_id, skill_id, tedi_id, workflow_instance_id,
				execution_epoch, runtime_environment, status, result, cost_summary
			) VALUES (?, 'org-1', ?, ?, 'wf-1', 2, 'production', 'completed', ?, ?)`,
		)
			.bind(
				execution.id,
				SKILL.id,
				TEDI_ID,
				JSON.stringify({ ok: 1 }),
				JSON.stringify({ schemaVersion: 1, wallMs: 12 }),
			)
			.run();

		const { execution: settled } = await client.executions.get({
			...seeded,
			executionId: execution.id,
		});
		expect(settled.status).toBe("completed");
		expect(settled.output).toEqual({ ok: 1 });
		expect(settled.costs).toEqual({ schemaVersion: 1, wallMs: 12 });
		expect(settled.completedAt).not.toBeNull();
		expect(settled.lineage.executionEpoch).toBe(2);

		// Terminal receipts are immutable audit evidence: mutate the run and
		// prove a re-read keeps the settled receipt byte-stable.
		await env.DB.prepare(
			"UPDATE skill_runs SET status = 'failed', error = 'late mutation' WHERE id = ?",
		)
			.bind(execution.id)
			.run();
		const { execution: reread } = await client.executions.get({
			...seeded,
			executionId: execution.id,
		});
		expect(reread).toEqual(settled);

		const moved = await retainGadgetExecutionBodies(
			createDbQueryClient(env.DB),
			workerEnv.R2_BUCKET,
			new Date(Date.now() + 9 * 86400000),
		);
		expect(moved.gadgetBodiesOffloaded).toBe(1);
		expect(
			await env.DB.prepare(
				"SELECT input, output, body_r2_key FROM os_gadget_executions WHERE id = ?",
			)
				.bind(execution.id)
				.first(),
		).toMatchObject({
			input: null,
			output: null,
			body_r2_key: expect.stringContaining("os-gadget-executions/v1/"),
		});
		expect(
			(await client.executions.get({ ...seeded, executionId: execution.id }))
				.execution,
		).toEqual(settled);

		// Older receipts have no request fingerprint, and their original input
		// may now live in object storage.
		await env.DB.prepare(
			"UPDATE os_gadget_executions SET policy_decision = ? WHERE id = ?",
		)
			.bind(JSON.stringify(settled.policyDecision), execution.id)
			.run();
		expect(await client.gadgets.run(request)).toEqual({ execution: settled });
		await expect(
			client.gadgets.run({ ...request, input: { query: "oldest" } }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const { items } = await client.executions.list({ ...seeded, limit: 10 });
		expect(items.find((item) => item.id === execution.id)).toEqual(settled);
	});

	it("pages through execution receipts in newest-first order", async () => {
		const { env } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);
		const ids = [];
		for (const createdAt of [
			"2026-01-01T00:00:00.000Z",
			"2026-01-02T00:00:00.000Z",
			"2026-01-03T00:00:00.000Z",
		]) {
			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
				capabilities: ["files:write"],
			});
			await env.DB.prepare(
				"UPDATE os_gadget_executions SET created_at = ? WHERE id = ?",
			)
				.bind(createdAt, execution.id)
				.run();
			ids.unshift(execution.id);
		}

		const first = await client.executions.list({ ...seeded, limit: 1 });
		expect(first).toMatchObject({
			items: [{ id: ids[0] }],
			truncated: true,
			nextOffset: 1,
		});
		const second = await client.executions.list({
			...seeded,
			limit: 1,
			offset: first.nextOffset!,
		});
		expect(second).toMatchObject({
			items: [{ id: ids[1] }],
			truncated: true,
			nextOffset: 2,
		});
		const last = await client.executions.list({
			...seeded,
			limit: 1,
			offset: second.nextOffset!,
		});
		expect(last).toMatchObject({
			items: [{ id: ids[2] }],
			truncated: false,
			nextOffset: null,
		});
	});

	it("returns the recorded receipt for a duplicate idempotencyKey without re-admitting", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		const request = {
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "stable-key",
			input: { query: "newest", limit: 3 },
		};
		const first = await client.gadgets.run(request);
		const second = await client.gadgets.run({
			...request,
			input: { limit: 3, query: "newest" },
		});
		expect(second).toEqual(first);
		for (const change of [
			{ tediId: WORK_ITEM_ID },
			{ input: { query: "oldest", limit: 3 } },
			{ workItemId: WORK_ITEM_ID },
			{ capabilities: [] },
			{ resourceDelegationIds: [WORK_ITEM_ID] },
		]) {
			await expect(
				client.gadgets.run({ ...request, ...change }),
			).rejects.toMatchObject({ code: "CONFLICT" });
		}
		expect(dispatches).toHaveLength(1);
		expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledTimes(1);
		// A stricter caller posture is a distinct logical request. Reusing a key
		// from a policy-mode dispatch must never bypass the required approval.
		const required = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			approvalMode: "required",
			idempotencyKey: "stable-key",
		});
		expect(required.execution.id).not.toBe(first.execution.id);
		expect(required.execution.status).toBe("awaiting_approval");
		expect(dispatches).toHaveLength(1);
		// A different key admits a fresh execution.
		const third = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "another-key",
		});
		expect(third.execution.id).not.toBe(first.execution.id);
	});

	it("rejects changed input when a concurrent request inserts the receipt first", async () => {
		const { env } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);
		const blocked = readyPreflight({ status: "blocked" });
		const enteredPreflight = Promise.withResolvers<void>();
		const releasePreflight = Promise.withResolvers<typeof blocked>();
		mocks.resolveWorkItemExecutionPreflight
			.mockResolvedValue(blocked)
			.mockImplementationOnce(() => {
				enteredPreflight.resolve();
				return releasePreflight.promise;
			});

		const request = { ...seeded, tediId: TEDI_ID, idempotencyKey: "race" };
		const delayed = client.gadgets.run({ ...request, input: 1 });
		const conflict = expect(delayed).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await enteredPreflight.promise;
		try {
			const winner = await client.gadgets.run({ ...request, input: 2 });
			expect(winner.execution.status).toBe("denied");
			expect(await client.gadgets.run({ ...request, input: 2 })).toEqual(
				winner,
			);
		} finally {
			releasePreflight.resolve(blocked);
			await conflict;
		}
	});

	it("denies with gadget_not_executable when the manifest resolves no runnable skill", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);

		// No skillSlug and a non-slug entry: nothing to dispatch.
		const pathSeeded = await seedRunnableGadget(client, {
			entry: "widgets/surface.tsx",
			capabilities: [],
		});
		const noSlug = await client.gadgets.run({
			...pathSeeded,
			tediId: TEDI_ID,
		});
		expect(noSlug.execution.status).toBe("denied");
		expect(noSlug.execution.policyDecision.reasons[0]).toMatch(
			/^gadget_not_executable:/,
		);

		// A slug that resolves no skill.
		mocks.getSkillEntryBySlug.mockResolvedValue(undefined);
		const seeded = await seedRunnableGadget(client, undefined, "Ops 2");
		const missing = await client.gadgets.run({ ...seeded, tediId: TEDI_ID });
		expect(missing.execution.status).toBe("denied");
		expect(missing.execution.policyDecision.reasons).toEqual([
			"gadget_not_executable: no skill exists for slug inbox-triage",
		]);

		// A skill without the executable workflow source.
		mocks.getSkillEntryBySlug.mockResolvedValue({ ...SKILL, files: {} });
		const inert = await client.gadgets.run({ ...seeded, tediId: TEDI_ID });
		expect(inert.execution.status).toBe("denied");
		expect(inert.execution.policyDecision.reasons[0]).toContain(
			"has no files['scripts/workflow.ts']",
		);

		expect(dispatches).toHaveLength(0);
		expect(mocks.authorizeRuntimeBudget).not.toHaveBeenCalled();
	});

	it("denies before governed resolution on an undeclared capability", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		const request = {
			...seeded,
			tediId: TEDI_ID,
			capabilities: ["email:read", "files:write"],
			idempotencyKey: "denied-key",
		};
		const { execution } = await client.gadgets.run(request);
		expect(execution.status).toBe("denied");
		expect(execution.policyDecision.reasons).toEqual([
			"undeclared capability: files:write",
		]);
		expect(await client.gadgets.run(request)).toEqual({ execution });
		await expect(
			client.gadgets.run({ ...request, capabilities: ["files:write"] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.resolveWorkItemExecutionPreflight).not.toHaveBeenCalled();
		expect(dispatches).toHaveLength(0);
	});

	it("records a denied receipt for an invalid stored manifest", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);
		await env.DB.prepare(
			"UPDATE os_gadget_revisions SET manifest = ? WHERE gadget_id = ?",
		)
			.bind('{"entry":"inbox-triage","capabilities":false}', seeded.gadgetId)
			.run();

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		expect(execution).toMatchObject({
			revision: 1,
			status: "denied",
			policyDecision: {
				allowed: false,
				reasons: ["app revision manifest is invalid"],
			},
		});
		expect(
			await client.executions.get({ ...seeded, executionId: execution.id }),
		).toEqual({ execution });
		expect(dispatches).toHaveLength(0);
	});

	it.each(["[", "[42]"])(
		"denies a resource slot with invalid stored scopes (%s)",
		async (storedScopes) => {
			const { env, dispatches } = governedEnv();
			const client = governedClient(env);
			const seeded = await seedRunnableGadget(client, {
				entry: "surface.tsx",
				skillSlug: "inbox-triage",
				resourceGrants: [{ slot: "reference", operations: ["read"] }],
			});
			await env.DB.prepare(
				`INSERT INTO os_workspace_resources (
				id, organization_id, workspace_id, slot, provider_id, connection_scope,
				required_scopes, resource_type, provider_resource_id, name, created_by_kind, created_by_id,
				created_at, updated_at
			) VALUES (?, 'org-1', ?, 'reference', 'web', 'tenant', ?, 'link', 'https://example.test',
				'Reference', 'user', 'user-1', datetime('now'), datetime('now'))`,
			)
				.bind(crypto.randomUUID(), seeded.workspaceId, storedScopes)
				.run();

			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
			});
			expect(execution).toMatchObject({
				status: "denied",
				policyDecision: {
					allowed: false,
					reasons: ["resource slot reference has invalid scopes"],
				},
			});
			expect(dispatches).toHaveLength(0);
		},
	);

	it.each(["tedi", "Work Item"])(
		"rejects an archived app run with an unowned %s before recording a receipt",
		async (reference) => {
			const { env } = governedEnv();
			const client = governedClient(env);
			const seeded = await seedRunnableGadget(client);
			await client.gadgets.archive(seeded);

			if (reference === "tedi") {
				mocks.getTediOrganizationId.mockResolvedValueOnce("org-2");
			} else {
				mocks.getWorkItemById.mockResolvedValueOnce(null);
			}

			await expect(
				client.gadgets.run({
					...seeded,
					tediId: TEDI_ID,
					workItemId: WORK_ITEM_ID,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			const { items } = await client.executions.list({ ...seeded, limit: 10 });
			expect(items).toEqual([]);
		},
	);

	it("records a denied receipt carrying the billing denial code", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		mocks.authorizeRuntimeBudget.mockResolvedValue({
			allowed: false,
			code: "monthly_allowance_exhausted",
			entitlement: null,
		});

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		expect(execution.status).toBe("denied");
		expect(execution.policyDecision.reasons).toEqual([
			"billing_denied: monthly_allowance_exhausted",
		]);
		expect(execution.lineage.billingReservationId).toBeNull();
		expect(dispatches).toHaveLength(0);
	});

	const actors = [
		["user:abc", "user:abc"],
		["approver-1", "user:approver-1"],
		["tedi:reviewer", "tedi:reviewer"],
		["apikey:key-1", "apikey:key-1"],
		["policy", "policy:policy"],
	];
	it.each(actors)("%s dispatches as %s", async (resolvedBy, createdBy) => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		mocks.resolveWorkItemExecutionPreflight.mockResolvedValue(
			readyPreflight({
				status: "needs_approval",
				dispatchAllowed: false,
				decisions: [
					{
						kind: "policy",
						subject: "default",
						verdict: "approval_required",
						reason:
							"the active policy requires human approval before autonomous dispatch",
					},
				],
			}),
		);

		const request = {
			...seeded,
			tediId: TEDI_ID,
			input: { query: "newest" },
			idempotencyKey: "approval-replay",
		};
		const parked = await client.gadgets.run(request);
		expect(parked.execution.status).toBe("awaiting_approval");
		expect(parked.execution.lineage.runId).toBeNull();
		const approvalRequestId = parked.execution.lineage.approvalRequestId;
		expect(approvalRequestId).toEqual(expect.any(String));
		expect(dispatches).toHaveLength(0);
		expect(mocks.createApprovalRequest).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: approvalRequestId,
				tediId: TEDI_ID,
				orgId: "org-1",
				actionType: "os_gadget_execution",
				payload: expect.objectContaining({
					executionId: parked.execution.id,
					skillSlug: "inbox-triage",
				}),
			}),
		);

		const approval = {
			id: approvalRequestId,
			tediId: TEDI_ID,
			orgId: "org-1",
			actionType: "os_gadget_execution",
			description: "Dispatch Inbox Triage",
			payload: {
				executionId: parked.execution.id,
				gadgetId: seeded.gadgetId,
				skillSlug: "inbox-triage",
			},
			status: "approved",
			createdAt: "2026-08-17T00:00:00.000Z",
			expiresAt: "2026-08-20T00:00:00.000Z",
			resolvedAt: "2026-08-17T00:01:00.000Z",
			resolvedBy,
			resolution: "Approved in Activity",
			workflowId: `approval-${approvalRequestId}`,
		} as const;
		const resumed = await settleOsGadgetApproval(
			userContext({ env, organizationId: "org-1" }),
			approval,
		);
		expect(resumed.execution).toMatchObject({
			status: "queued",
			runId: parked.execution.id,
			workflowInstanceId: "wf-1",
			billingReservationId: "resv-1",
			approvalRequestId,
		});
		expect(resumed.dispatched).toBe(true);
		expect(dispatches).toHaveLength(1);
		expect(dispatches[0]).toMatchObject({
			runId: parked.execution.id,
			createdBy,
			tediId: TEDI_ID,
			params: { query: "newest" },
			idempotencyKey: `gadget-approval:${approvalRequestId}:${parked.execution.id}`,
		});
		expect((await client.gadgets.run(request)).execution.id).toBe(
			parked.execution.id,
		);
		await expect(
			client.gadgets.run({ ...request, capabilities: ["email:read"] }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		// Duplicate resolution/event replay observes the durable lineage and
		// performs no second runtime call or billing reservation.
		const replay = await settleOsGadgetApproval(
			userContext({ env, organizationId: "org-1" }),
			approval,
		);
		expect(replay.dispatched).toBe(false);
		expect(dispatches).toHaveLength(1);
		expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledTimes(1);
	});

	it("settles rejection and approval-time budget expiry without dispatch", async () => {
		for (const scenario of ["rejected", "budget_expired"] as const) {
			vi.clearAllMocks();
			mocks.getTediOrganizationId.mockResolvedValue("org-1");
			mocks.getTediById.mockResolvedValue({
				id: TEDI_ID,
				organizationId: "org-1",
				runtimeProfileId: "7c6b5a49-3d2e-4f1a-8b9c-0d1e2f3a4b5c",
			});
			mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
			mocks.getRuntimeProfileById.mockResolvedValue({ config: {} });
			mocks.resolveWorkItemExecutionPreflight.mockResolvedValue(
				readyPreflight({ status: "needs_approval", dispatchAllowed: false }),
			);
			mocks.authorizeRuntimeBudget.mockResolvedValue(
				scenario === "budget_expired"
					? {
							allowed: false,
							code: "monthly_allowance_exhausted",
							entitlement: null,
						}
					: {
							allowed: true,
							settlementMode: "external",
							attributionVersion: 1,
							reservationId: null,
							expiresAt: null,
							estimatedCredits: null,
						},
			);
			mocks.createApprovalRequest.mockImplementation(
				async (_db: unknown, data: Record<string, unknown>) => ({
					...data,
					status: "pending",
				}),
			);

			const { env, dispatches } = governedEnv();
			const client = governedClient(env);
			const seeded = await seedRunnableGadget(
				client,
				undefined,
				`Ops ${scenario}`,
			);
			const parked = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
			});
			const approvalRequestId = parked.execution.lineage.approvalRequestId;
			expect(approvalRequestId).toEqual(expect.any(String));
			const approval = {
				id: approvalRequestId as string,
				tediId: TEDI_ID,
				orgId: "org-1",
				actionType: "os_gadget_execution",
				description: "Dispatch Gadget",
				payload: { executionId: parked.execution.id },
				status: scenario === "rejected" ? "rejected" : "approved",
				createdAt: "2026-08-17T00:00:00.000Z",
				expiresAt: "2026-08-20T00:00:00.000Z",
				resolvedAt: "2026-08-17T00:01:00.000Z",
				resolvedBy: "approver-1",
				resolution: scenario,
				workflowId: `approval-${approvalRequestId}`,
			} as const;
			const settled = await settleOsGadgetApproval(
				userContext({ env, organizationId: "org-1" }),
				approval,
			);
			expect(settled.execution).toMatchObject({
				status: "denied",
				completedAt: expect.any(String),
			});
			expect(settled.execution?.error).toContain(
				scenario === "rejected"
					? "approval_rejected"
					: "billing_denied: monthly_allowance_exhausted",
			);
			if (scenario === "budget_expired") {
				expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledWith(
					expect.objectContaining({
						tenantPaid: false,
						request: expect.objectContaining({
							provider: "azure-openai",
							model: "platform-chat",
						}),
					}),
				);
			}
			expect(dispatches).toHaveLength(0);
		}
	});

	it("retries a failed dispatch with one deterministic run and can terminalize it", async () => {
		const { env } = governedEnv();
		const attempts: Array<Record<string, unknown>> = [];
		(env as Record<string, unknown>).SKILL_RUNTIME = {
			fetch: async (_url: unknown, init?: { body?: BodyInit }) => {
				attempts.push(JSON.parse(String(init?.body ?? "{}")));
				throw new Error("skill runtime unavailable");
			},
		};
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(
			client,
			undefined,
			"Ops failed dispatch",
		);
		mocks.resolveWorkItemExecutionPreflight.mockResolvedValue(
			readyPreflight({ status: "needs_approval", dispatchAllowed: false }),
		);
		const parked = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		const approvalRequestId = parked.execution.lineage
			.approvalRequestId as string;
		const approval = {
			id: approvalRequestId,
			tediId: TEDI_ID,
			orgId: "org-1",
			actionType: "os_gadget_execution",
			description: "Dispatch Gadget",
			payload: { executionId: parked.execution.id },
			status: "approved",
			createdAt: "2026-08-17T00:00:00.000Z",
			expiresAt: "2026-08-20T00:00:00.000Z",
			resolvedAt: "2026-08-17T00:01:00.000Z",
			resolvedBy: "approver-1",
			resolution: "approved",
			workflowId: `approval-${approvalRequestId}`,
		} as const;
		const context = userContext({ env, organizationId: "org-1" });
		await expect(settleOsGadgetApproval(context, approval)).rejects.toThrow(
			"skill runtime unavailable",
		);
		await expect(settleOsGadgetApproval(context, approval)).rejects.toThrow(
			"skill runtime unavailable",
		);
		expect(attempts).toHaveLength(2);
		expect(attempts[0]).toMatchObject({
			runId: parked.execution.id,
			idempotencyKey: `gadget-approval:${approvalRequestId}:${parked.execution.id}`,
		});
		expect(attempts[1]).toEqual(attempts[0]);

		const failed = await failOsGadgetApprovalDispatch(
			context,
			approval,
			new Error("dispatch retries exhausted"),
		);
		expect(failed).toMatchObject({
			status: "failed",
			error: "dispatch retries exhausted",
			completedAt: expect.any(String),
		});
		expect(
			await failOsGadgetApprovalDispatch(context, approval, "replay"),
		).toBe(null);
	});

	it("leaves one pending approval for concurrent required runs with the same key", async () => {
		const env = createEnv([tediApprovalRequests]);
		const { createApprovalRequest } = await vi.importActual<
			typeof import("@tedix/db/queries/approvals")
		>("@tedix/db/queries/approvals");
		mocks.createApprovalRequest.mockImplementation(createApprovalRequest);
		const bothWorkflowsStarted = Promise.withResolvers<void>();
		const workflowIds: string[] = [];
		const create = vi.fn(async ({ id }: { id: string }) => {
			workflowIds.push(id);
			if (workflowIds.length === 2) bothWorkflowsStarted.resolve();
			// Hold both calls here so neither can insert its receipt first.
			await bothWorkflowsStarted.promise;
		});
		const terminate = vi.fn().mockResolvedValue(undefined);
		const get = vi.fn().mockResolvedValue({ terminate });
		(env as Record<string, unknown>).APPROVAL_WORKFLOW = { create, get };
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);
		const input = {
			...seeded,
			tediId: TEDI_ID,
			approvalMode: "required" as const,
			idempotencyKey: "concurrent-required",
		};

		const [first, duplicate] = await Promise.all([
			client.gadgets.run(input),
			client.gadgets.run(input),
		]);

		expect(duplicate.execution).toEqual(first.execution);
		expect(first.execution.status).toBe("awaiting_approval");
		const approvalRequestId = first.execution.lineage.approvalRequestId;
		const { results } = await env.DB.prepare(
			"SELECT id, status, workflow_id FROM tedi_approval_requests",
		).all<{ id: string; status: string; workflow_id: string }>();
		expect(results).toHaveLength(2);
		expect(results.filter((row) => row.status === "pending")).toEqual([
			{
				id: approvalRequestId,
				status: "pending",
				workflow_id: `approval-${approvalRequestId}`,
			},
		]);
		const cancelled = results.find((row) => row.status === "cancelled");
		expect(cancelled).toBeDefined();
		expect(get.mock.calls).toEqual([[cancelled?.workflow_id]]);
		expect(terminate).toHaveBeenCalledOnce();
	});

	it.each(["throws", "unbound"] as const)(
		"denies an app run without leaving a pending approval when workflow creation is %s",
		async (failure) => {
			const { env, dispatches } = governedEnv();
			const { createApprovalRequest } = await vi.importActual<
				typeof import("@tedix/db/queries/approvals")
			>("@tedix/db/queries/approvals");
			const create = vi
				.fn()
				.mockRejectedValue(new Error("workflow unavailable"));
			if (failure === "throws") {
				mocks.createApprovalRequest.mockImplementationOnce(
					createApprovalRequest,
				);
				Object.assign(env, { APPROVAL_WORKFLOW: { create } });
			} else {
				Object.assign(env, { APPROVAL_WORKFLOW: undefined });
			}
			const client = governedClient(env);
			const seeded = await seedRunnableGadget(client);
			const request = {
				...seeded,
				tediId: TEDI_ID,
				approvalMode: "required" as const,
				idempotencyKey: "approval-workflow-unavailable",
			};

			const { execution } = await client.gadgets.run(request);
			expect(execution).toMatchObject({
				status: "denied",
				policyDecision: {
					reasons: [
						"The app run could not start because the approval workflow is unavailable.",
					],
				},
				lineage: { approvalRequestId: null, runId: null },
			});
			const retry = await client.gadgets.run(request);
			expect(retry.execution).toEqual(execution);
			expect(dispatches).toHaveLength(0);

			const { data } = await listApprovalRequests(createDbClient(env.DB), {
				orgId: "org-1",
				actionType: "os_gadget_execution",
			});
			if (failure === "throws") {
				expect(create).toHaveBeenCalledOnce();
				expect(data).toMatchObject([
					{
						status: "cancelled",
						payload: { executionId: execution.id },
						resolution: execution.policyDecision.reasons[0],
					},
				]);
			} else {
				expect(mocks.createApprovalRequest).not.toHaveBeenCalled();
				expect(data).toEqual([]);
			}
		},
	);

	it("parks a policy-ready run when the caller explicitly requires approval", async () => {
		const { env, dispatches } = governedEnv();
		const client = governedClient(env);
		const seeded = await seedRunnableGadget(client);

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			approvalMode: "required",
			input: { query: "newest" },
		});
		expect(execution).toMatchObject({
			status: "awaiting_approval",
			grantedCapabilities: ["email:read"],
			policyDecision: {
				allowed: false,
				reasons: [
					"the caller requires explicit human approval before dispatch",
				],
			},
		});
		expect(execution.lineage.runId).toBeNull();
		expect(execution.lineage.tediId).toBe(TEDI_ID);
		expect(execution.lineage.approvalRequestId).toEqual(expect.any(String));
		expect(dispatches).toHaveLength(0);
		expect(mocks.resolveWorkItemExecutionPreflight).toHaveBeenCalledOnce();
		expect(mocks.authorizeRuntimeBudget).not.toHaveBeenCalled();
		// A parked run gives the tedi no Workspace role.
		expect(mocks.ensureWorkspaceTediRole).not.toHaveBeenCalled();
	});
});
