import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { ORPCError } from "@orpc/server";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { env as workerEnv } from "cloudflare:workers";
import { retainGadgetExecutionBodies } from "../../services/os-gadget-execution-body-store";
import {
	getApprovalRequestById,
	listApprovalRequests,
} from "@tedix/db/queries/approval-reads";
import { recordRunArtifact } from "@tedix/db/queries/artifact-writes";
import * as personalDelegations from "@tedix/db/queries/personal-resource-delegations";
import * as osWorkspaceResources from "@tedix/db/queries/os-workspaces/resources";
import * as delegationRun from "../../services/personal-resource-delegation-run";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	failOsGadgetApprovalDispatch,
	settleOsGadgetApproval,
} from "../../services/os-gadget-approval-settlement";
import { authorizeGadgetInference } from "../../services/os-gadget-execution-preflight";

import { createEnv } from "./__tests__/os-workspaces-env";
import {
	workspaceClient,
	userContext,
} from "./__tests__/os-workspaces-clients";

// Mock admission and runtime dependencies; persist receipts and approvals in Postgres.
const mocks = vi.hoisted(() => ({
	authorizeRuntimeBudget: vi.fn(),
	getOrganizationRunnerPolicy: vi.fn(),
	getPublishedModelCatalog: vi.fn(),
	getRuntimeProfileById: vi.fn(),
	getSkillEntryBySlug: vi.fn(),
	getTediById: vi.fn(),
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
vi.mock(
	"@tedix/db/queries/cognitive/skill-lookups",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/skill-lookups")
		>()),
		getSkillEntryBySlug: mocks.getSkillEntryBySlug,
	}),
);
vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: mocks.getTediById,
	getTediOrganizationId: mocks.getTediOrganizationId,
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
	}),
);

describe("governed gadget dispatch", () => {
	const TEDI_ID = "3d1a6a2e-8a4f-4b6e-9c1d-0f2e3a4b5c6d";
	const WORK_ITEM_ID = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
	const RUNTIME_PROFILE_ID = "7c6b5a49-3d2e-4f1a-8b9c-0d1e2f3a4b5c";
	const BILLING_DENIAL = {
		allowed: false,
		code: "monthly_allowance_exhausted",
		entitlement: null,
	};

	const SKILL = {
		id: "b4a3c2d1-e0f9-4a8b-9c7d-6e5f4a3b2c1d",
		slug: "inbox-triage",
		revision: 3,
		files: { "scripts/workflow.ts": "export default async () => ({})" },
		content: "# Inbox Triage\n\nGoverned gadget executable.",
	};

	function preflight(status = "ready") {
		return {
			status,
			runtimeProfile: { id: RUNTIME_PROFILE_ID },
			decisions: [],
			blockingReasons: [],
		};
	}

	/** createEnv + a SKILL_RUNTIME binding that records every /run dispatch body. */
	async function governedEnv(runtimeError?: Error) {
		const env = await createEnv();
		await env.engine.query(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1,'org-1','Reviewer','reviewer')",
			[TEDI_ID],
		);
		await env.engine.query(
			"INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content) VALUES ($1,'org-1',$2,'Inbox triage',$3,$4)",
			[SKILL.id, TEDI_ID, SKILL.slug, SKILL.content],
		);
		Object.assign(env, { APPROVAL_WORKFLOW: { create: vi.fn() } });
		const dispatches: Array<Record<string, unknown>> = [];
		(env as Record<string, unknown>).SKILL_RUNTIME = {
			fetch: async (_url: unknown, init?: { body?: BodyInit }) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<
					string,
					unknown
				>;
				dispatches.push(body);
				if (runtimeError) throw runtimeError;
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

	function governedClient(env: Awaited<ReturnType<typeof createEnv>>) {
		const context = userContext({ env, organizationId: "org-1" });
		(context as Record<string, unknown>).externalAgentSessionId =
			"claude:sess-1";
		return workspaceClient({ context });
	}

	async function setupGadget(
		manifest: Parameters<
			ReturnType<typeof governedClient>["gadgets"]["revise"]
		>[0]["manifest"] = {
			entry: "surface.tsx",
			skillSlug: SKILL.slug,
			capabilities: ["email:read"],
		},
		runtimeError?: Error,
	) {
		const { env, dispatches } = await governedEnv(runtimeError);
		const client = governedClient(env);
		const { workspace } = await client.workspaces.create({
			name: "Ops",
		});
		const { gadget } = await client.gadgets.create({
			workspaceId: workspace.id,
			name: "Inbox Triage",
		});
		const seeded = { workspaceId: workspace.id, gadgetId: gadget.id };
		await client.gadgets.revise({ ...seeded, manifest });
		return { env, dispatches, client, seeded };
	}

	async function parkForPolicyApproval(runtimeError?: Error) {
		const fixture = await setupGadget(undefined, runtimeError);
		mocks.resolveWorkItemExecutionPreflight.mockResolvedValue(
			preflight("needs_approval"),
		);
		const request = {
			...fixture.seeded,
			tediId: TEDI_ID,
			input: { query: "newest" },
			idempotencyKey: "approval-replay",
		};
		const { execution } = await fixture.client.gadgets.run(request);
		const approvalId = execution.lineage.approvalRequestId;
		if (!approvalId) throw new Error("Parked receipt lacks an approval id");
		const context = userContext({ env: fixture.env, organizationId: "org-1" });
		const approval = await getApprovalRequestById(
			context.db,
			approvalId,
			"org-1",
		);
		if (!approval) throw new Error("Parked receipt lacks a persisted approval");
		return {
			...fixture,
			execution,
			request,
			approval,
			settle: (decision: typeof approval) =>
				withCoreStore(context.env, () =>
					settleOsGadgetApproval(
						{ ...context, db: coreDb(context.env) },
						decision,
					),
				),
			fail: (decision: typeof approval, error: unknown) =>
				withCoreStore(context.env, () =>
					failOsGadgetApprovalDispatch(
						{ ...context, db: coreDb(context.env) },
						decision,
						error,
					),
				),
		};
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getTediOrganizationId.mockResolvedValue("org-1");
		mocks.getTediById.mockResolvedValue({
			id: TEDI_ID,
			organizationId: "org-1",
			runtimeProfileId: RUNTIME_PROFILE_ID,
		});
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		mocks.getRuntimeProfileById.mockResolvedValue({
			config: { modelPolicy: { chatModelRef: "azure-openai/gpt-5.6-terra" } },
		});
		mocks.getPublishedModelCatalog.mockResolvedValue(
			modelCatalogConfig([modelCatalogEntry("azure-openai/platform-chat")]),
		);
		mocks.resolveWorkItemExecutionPreflight.mockResolvedValue(preflight());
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
	});

	it.each([
		[null, "gateway", "team/vendor/chat"],
		[RUNTIME_PROFILE_ID, "openai", "team-chat"],
	])(
		"uses the organization route with runtime profile %s",
		async (runtimeProfileId, provider, model) => {
			const env = await createEnv();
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

			await authorizeGadgetInference(context, {
				orgId: "org-1",
				tediId: TEDI_ID,
				runtimeProfileId,
				executionId: "execution-1",
			});
			expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledWith(
				expect.objectContaining({
					preflightOnly: true,
					tenantPaid: true,
					request: expect.objectContaining({
						organizationId: "org-1",
						provider,
						model,
					}),
				}),
			);
		},
	);

	it("dispatches the manifest's skill through skill-runtime with the template call shape", async () => {
		const { client, dispatches, seeded } = await setupGadget();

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

		expect(dispatches).toMatchObject([
			{
				runId: execution.id,
				createdBy: "user:user-1",
				workItemId: WORK_ITEM_ID,
				skillId: SKILL.id,
				skillRevision: SKILL.revision,
				orgId: "org-1",
				tediId: TEDI_ID,
				params: {
					query: "newest",
					_tedixContext: {
						organizationId: "org-1",
						workspace: { id: seeded.workspaceId },
						gadget: {
							id: seeded.gadgetId,
							revisionId: execution.revisionId,
						},
					},
				},
				workflowSource: SKILL.files["scripts/workflow.ts"],
			},
		]);
		expect(dispatches[0]).not.toHaveProperty("params._tedixContext.token");

		expect(execution).toMatchObject({
			status: "queued",
			grantedCapabilities: ["email:read"],
			lineage: {
				runId: execution.id,
				workflowInstanceId: "wf-1",
				billingReservationId: "resv-1",
				agentSessionId: "claude:sess-1",
			},
		});

		expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledWith(
			expect.objectContaining({
				request: expect.objectContaining({
					source: "gadget",
					provider: "azure-openai",
					model: "gpt-5.6-terra",
					tediId: TEDI_ID,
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

	async function setupCalendarExport() {
		const fixture = await setupGadget({
			entry: "calendar-builder",
			skillSlug: "inbox-triage",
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
		const { env, client, seeded } = fixture;
		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		await env.engine.query(
			"UPDATE os_gadget_executions SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = $1",
			[execution.id],
		);
		return {
			...fixture,
			exportInput: {
				...seeded,
				executionId: execution.id,
				exportId: "calendar",
			},
		};
	}

	it("serves only exports declared by the completed run's pinned revision", async () => {
		const { env, client, seeded, exportInput } = await setupCalendarExport();
		const { executionId } = exportInput;
		await client.gadgets.revise({
			...seeded,
			manifest: { entry: "calendar-builder", skillSlug: SKILL.slug },
		});

		const db = env.db;
		await env.engine.query(
			"INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status) VALUES (1, $1,'org-1',$2,$3,'wf-calendar','test','completed')",
			[executionId, SKILL.id, TEDI_ID],
		);
		const recordCalendar = (
			body: Pick<
				Parameters<typeof recordRunArtifact>[2],
				"value" | "r2Key" | "sizeBytes"
			>,
		) =>
			recordRunArtifact(
				db,
				{ organizationId: "org-1" },
				{
					runId: executionId,
					path: "outputs/calendar.json",
					outcome: "success",
					...body,
				},
			);
		await recordCalendar({
			value: {
				bytesBase64Encoded: btoa("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"),
				mimeType: "text/calendar",
			},
		});

		const exported = await client.executions.export(exportInput);
		expect(exported).toMatchObject({
			descriptor: { id: "calendar", version: 1 },
			fileName: expect.stringMatching(/\.ics$/),
			sizeBytes: 32,
		});
		const url = new URL(exported.url);
		expect(url.pathname).toBe(
			`/skill-media/${executionId}/outputs/calendar.json`,
		);
		expect(url.searchParams.get("download")).toBe(exported.fileName);
		expect(url.searchParams.get("sig")).toBeTruthy();

		await recordCalendar({
			value: null,
			r2Key: `${executionId}/bodies/calendar`,
			sizeBytes: 128,
		});
		const get = vi.fn().mockResolvedValue(null);
		(env as Record<string, unknown>).SKILL_ARTIFACTS = { get };
		await expect(client.executions.export(exportInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const readBody = vi.fn();
		get.mockResolvedValueOnce({ size: 35 * 1024 * 1024 + 1, text: readBody });
		await expect(client.executions.export(exportInput)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("exceeds the supported download size"),
		});
		expect(readBody).not.toHaveBeenCalled();

		await expect(
			client.executions.export({
				...exportInput,
				exportId: "undeclared",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("refuses to turn source-derived Gadget bytes into a bearer export", async () => {
		const { env, client, seeded, exportInput } = await setupCalendarExport();
		await env.engine.query(
			"UPDATE os_gadget_executions SET resource_access_envelope = $1 WHERE id = $2",
			[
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
				exportInput.executionId,
			],
		);

		await expect(client.executions.export(exportInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("bearer"),
		});
	});

	it("does not let a manual personal attachment satisfy a named grant", async () => {
		const { client, dispatches, seeded } = await setupGadget({
			entry: "lead-triage",
			skillSlug: SKILL.slug,
			resourceGrants: [{ slot: "customer_repo", operations: ["read"] }],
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
		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		expect(execution).toMatchObject({
			status: "denied",
			policyDecision: {
				reasons: ["resource slot customer_repo has no active selection"],
			},
		});
		expect(dispatches).toHaveLength(0);
	});

	it("reads each personal delegation once per dispatch, not once per grant", async () => {
		const slots = ["repo_a", "repo_b"];
		const { env, client, seeded } = await setupGadget({
			entry: "lead-triage",
			skillSlug: SKILL.slug,
			resourceGrants: slots.map((slot) => ({ slot, operations: ["read"] })),
		});
		const repository = {
			organizationId: "org-1",
			workspaceId: seeded.workspaceId,
			providerId: "github",
			resourceType: "repository",
			connectionInstanceId: "00000000-0000-4000-8000-000000000004",
		};
		const resources = slots.map((slot) => ({
			...repository,
			id: crypto.randomUUID(),
			slot,
			status: "active",
			connectionScope: "user",
			personalOwnerUserId: "user-1",
			providerResourceId: slot,
			name: slot,
			requiredScopes: '["read"]',
		}));
		const delegations = [
			...resources,
			{
				id: crypto.randomUUID(),
				providerResourceId: "unbound",
			},
		].map((resource) => ({
			...repository,
			id: crypto.randomUUID(),
			resourceId: resource.id,
			providerResourceId: resource.providerResourceId,
			tediId: TEDI_ID,
			skillId: SKILL.id,
			ownerUserId: "user-1",
			requiredScopes: ["read"],
			operations: ["read"],
			toolIds: ["list_repos"],
			revokedAt: null,
		}));
		using resourceSpy = vi
			.spyOn(osWorkspaceResources, "listOsWorkspaceResources")
			.mockResolvedValue(resources as never);
		using readSpy = vi
			.spyOn(personalDelegations, "getPersonalResourceDelegation")
			.mockImplementation(
				async (_db, { id }) =>
					delegations.find((row) => row.id === id) as never,
			);
		using validateSpy = vi
			.spyOn(delegationRun, "validatePersonalRunSources")
			.mockImplementation(
				async (_context, input) => input.resourceAccessEnvelope,
			);

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			resourceDelegationIds: delegations.map(({ id }) => id),
		});

		expect(readSpy).toHaveBeenCalledTimes(delegations.length);
		expect(execution.status).toBe("queued");
		const envelope = (
			await env.engine.query<{ resource_access_envelope: string }>(
				"SELECT resource_access_envelope FROM os_gadget_executions WHERE id = $1",
				[execution.id],
			)
		).rows[0];
		expect(JSON.parse(envelope!.resource_access_envelope)).toMatchObject({
			sources: delegations.slice(0, slots.length).map(({ id }) => ({
				delegationId: id,
			})),
		});
	});

	it.each([
		{
			error: new Error("D1_ERROR: internal query details", {
				cause: new TypeError("internal driver details"),
			}),
			reason: "personal consent could not be checked",
			exception: { type: "Error", cause: { type: "TypeError" } },
		},
		{
			error: new ORPCError("BAD_REQUEST", {
				message: "Personal consent expired",
			}),
			reason: "Personal consent expired",
			exception: null,
		},
	])(
		"returns the safe personal consent reason: $reason",
		async ({ error, reason, exception }) => {
			const { client, seeded } = await setupGadget({
				entry: "lead-triage",
				skillSlug: SKILL.slug,
				resourceGrants: [{ slot: "repo", operations: ["read"] }],
			});
			using resourceSpy = vi
				.spyOn(osWorkspaceResources, "listOsWorkspaceResources")
				.mockResolvedValue([
					{
						slot: "repo",
						connectionScope: "user",
						requiredScopes: '["read"]',
					} as never,
				]);
			using delegationSpy = vi
				.spyOn(personalDelegations, "getPersonalResourceDelegation")
				.mockRejectedValueOnce(error);
			using errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
				resourceDelegationIds: [crypto.randomUUID()],
			});

			expect(execution.status).toBe("denied");
			expect(execution.policyDecision?.reasons).toEqual([
				`resource slot repo: ${reason}`,
			]);
			expect(errorLog.mock.calls).toEqual(
				exception
					? [["Failed to check app run personal consent", { exception }]]
					: [],
			);
		},
	);

	it("settles a dispatched receipt from run evidence at read time", async () => {
		const { env, client, seeded } = await setupGadget();
		const note =
			"Proof: run settled charge USD 0.4177 provider cost (4,177 credits).";

		const request = {
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "settle-1",
			input: { query: "newest" },
		};
		const { execution } = await client.gadgets.run(request);
		// The runtime terminated the run; only its skill_runs evidence knows.
		await env.engine.query(
			"UPDATE os_gadget_executions SET runtime_environment = 'production' WHERE id = $1",
			[execution.id],
		);
		await env.engine.query(
			`INSERT INTO skill_runs (skill_revision, 
				id, organization_id, skill_id, tedi_id, workflow_instance_id,
				execution_epoch, runtime_environment, status, result, cost_summary
			) VALUES (1, $1, 'org-1', $2, $3, 'wf-1', 2, 'production', 'completed', $4, $5)`,
			[
				execution.id,
				SKILL.id,
				TEDI_ID,
				JSON.stringify({ ok: 1, note }),
				JSON.stringify({ schemaVersion: 1, wallMs: 12 }),
			],
		);

		const receipt = { ...seeded, executionId: execution.id };
		const { execution: settled } = await client.executions.get(receipt);
		expect(settled).toMatchObject({
			status: "completed",
			output: { ok: 1, note: expect.stringContaining("[see ") },
			costs: { schemaVersion: 1, wallMs: 12 },
			completedAt: expect.any(String),
			lineage: { executionEpoch: 2 },
		});
		expect(JSON.stringify(settled.output)).not.toMatch(/0\.4177|4,177/);
		const stored = await env.engine.query(
			"SELECT output FROM os_gadget_executions WHERE id = $1",
			[execution.id],
		);
		expect(stored.rows[0]).toMatchObject({
			output: JSON.stringify({ ok: 1, note }),
		});

		// Terminal receipts are immutable audit evidence: mutate the run and
		// prove a re-read keeps the settled receipt byte-stable.
		await env.engine.query(
			"UPDATE skill_runs SET status = 'failed', error = 'late mutation' WHERE id = $1",
			[execution.id],
		);
		expect(await client.executions.get(receipt)).toEqual({
			execution: settled,
		});

		await retainGadgetExecutionBodies(
			env.db,
			workerEnv.R2_BUCKET,
			new Date(Date.now() + 9 * 86400000),
		);
		expect(
			(
				await env.engine.query(
					"SELECT input, output, body_r2_key FROM os_gadget_executions WHERE id = $1",
					[execution.id],
				)
			).rows[0],
		).toMatchObject({
			input: null,
			output: null,
			body_r2_key: expect.any(String),
		});

		// Older receipts have no request fingerprint, and their original input
		// may now live in object storage.
		await env.engine.query(
			"UPDATE os_gadget_executions SET policy_decision = $1 WHERE id = $2",
			[JSON.stringify(settled.policyDecision), execution.id],
		);
		expect(await client.gadgets.run(request)).toEqual({ execution: settled });
		await expect(
			client.gadgets.run({ ...request, input: { query: "oldest" } }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const { items } = await client.executions.list({ ...seeded, limit: 10 });
		expect(items).toEqual([settled]);
	});

	it("offloads later bodies when the oldest eligible row fails", async () => {
		const { env, client, seeded } = await setupGadget();
		const ids: string[] = [];
		for (const [index, completedAt] of [
			"2026-01-01T00:00:00.000Z",
			"2026-01-02T00:00:00.000Z",
		].entries()) {
			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
				idempotencyKey: `offload-${index}`,
				input: { query: `row-${index}` },
			});
			await env.engine.query(
				"UPDATE os_gadget_executions SET status = 'completed', completed_at = $1 WHERE id = $2",
				[completedAt, execution.id],
			);
			ids.push(execution.id);
		}
		// The first write belongs to the oldest row; its object keeps failing.
		let failingKey: string | undefined;
		const bucket = new Proxy(workerEnv.R2_BUCKET, {
			get(target, key) {
				if (key === "put")
					return (...args: Parameters<R2Bucket["put"]>) => {
						failingKey ??= args[0];
						return args[0] === failingKey
							? Promise.reject(new Error("R2"))
							: target.put(...args);
					};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		const result = await retainGadgetExecutionBodies(
			env.db,
			bucket,
			new Date("2026-02-01T00:00:00.000Z"),
		);

		expect(result).toMatchObject({
			gadgetBodiesOffloaded: 1,
			gadgetBodyOffloadFailures: 1,
		});
		const keys = await env.engine.query<{
			id: string;
			body_r2_key: string | null;
		}>(
			"SELECT id, body_r2_key FROM os_gadget_executions WHERE id IN ($1, $2)",
			[...ids],
		);
		const byId = new Map(keys.rows.map((row) => [row.id, row.body_r2_key]));
		expect(byId.get(ids[0])).toBeNull();
		expect(byId.get(ids[1])).toEqual(expect.any(String));
	});

	it("pages through execution receipts in newest-first order", async () => {
		const { env, client, seeded } = await setupGadget();
		const ids = [];
		for (const createdAt of [
			"2026-01-01T00:00:00.000Z",
			"2026-01-02T00:00:00.000Z",
		]) {
			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
				capabilities: ["files:write"],
			});
			await env.engine.query(
				"UPDATE os_gadget_executions SET created_at = $1 WHERE id = $2",
				[createdAt, execution.id],
			);
			ids.unshift(execution.id);
		}

		const first = await client.executions.list({ ...seeded, limit: 1 });
		expect(first).toMatchObject({
			items: [{ id: ids[0] }],
			truncated: true,
			nextOffset: 1,
		});
		const last = await client.executions.list({
			...seeded,
			limit: 1,
			offset: first.nextOffset!,
		});
		expect(last).toMatchObject({
			items: [{ id: ids[1] }],
			truncated: false,
			nextOffset: null,
		});
	});

	it("returns the recorded receipt for a duplicate idempotencyKey without re-admitting", async () => {
		const { dispatches, client, seeded } = await setupGadget();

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
	});

	it("rejects changed input when a concurrent request inserts the receipt first", async () => {
		const { client, seeded } = await setupGadget();
		const blocked = preflight("blocked");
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
		} finally {
			releasePreflight.resolve(blocked);
			await conflict;
		}
	});

	it("denies an app whose skill has no workflow source", async () => {
		const { client, dispatches, seeded } = await setupGadget();
		mocks.getSkillEntryBySlug.mockResolvedValueOnce({ ...SKILL, files: {} });
		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		expect(execution).toMatchObject({
			status: "denied",
			policyDecision: {
				reasons: [expect.stringMatching(/^gadget_not_executable:/)],
			},
		});

		expect(dispatches).toHaveLength(0);
	});

	it("does not dispatch an undeclared capability", async () => {
		const { dispatches, client, seeded } = await setupGadget();

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
			capabilities: ["email:read", "files:write"],
		});
		expect(execution).toMatchObject({
			status: "denied",
			policyDecision: { reasons: ["undeclared capability: files:write"] },
		});
		expect(dispatches).toHaveLength(0);
	});

	it("records a denied receipt for an invalid stored manifest", async () => {
		const { env, dispatches, client, seeded } = await setupGadget();
		await env.engine.query(
			"UPDATE os_gadget_revisions SET manifest = $1 WHERE gadget_id = $2",
			['{"entry":"inbox-triage","capabilities":false}', seeded.gadgetId],
		);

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
			const { env, dispatches, client, seeded } = await setupGadget({
				entry: "surface.tsx",
				skillSlug: "inbox-triage",
				resourceGrants: [{ slot: "reference", operations: ["read"] }],
			});
			await env.engine.query(
				`INSERT INTO os_workspace_resources (
				id, organization_id, workspace_id, slot, provider_id, connection_scope,
				required_scopes, resource_type, provider_resource_id, name, created_by_kind, created_by_id,
				created_at, updated_at
			) VALUES ($1, 'org-1', $2, 'reference', 'web', 'tenant', $3, 'link', 'https://example.test',
				'Reference', 'user', 'user-1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
				[crypto.randomUUID(), seeded.workspaceId, storedScopes],
			);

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
			const { client, seeded } = await setupGadget();
			await client.gadgets.archive(seeded);

			if (reference === "tedi") {
				mocks.getTediOrganizationId.mockResolvedValueOnce("org-2");
			} else {
				mocks.getWorkItemById.mockImplementationOnce(async (_db, id, orgId) =>
					orgId === "org-1" ? null : { id, orgId: "org-2" },
				);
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
		const { dispatches, client, seeded } = await setupGadget();
		mocks.authorizeRuntimeBudget.mockResolvedValueOnce(BILLING_DENIAL);

		const { execution } = await client.gadgets.run({
			...seeded,
			tediId: TEDI_ID,
		});
		expect(execution).toMatchObject({
			status: "denied",
			policyDecision: {
				reasons: ["billing_denied: monthly_allowance_exhausted"],
			},
			lineage: { billingReservationId: null },
		});
		expect(dispatches).toHaveLength(0);
	});

	it.each([
		["tedi:reviewer", "tedi:reviewer"],
		["policy", "policy:policy"],
	])("%s dispatches as %s", async (resolvedBy, createdBy) => {
		const { approval, settle, dispatches } = await parkForPolicyApproval();
		await settle({
			...approval,
			status: "approved",
			resolvedBy,
		});
		expect(dispatches).toMatchObject([{ createdBy }]);
	});

	it("does not re-admit or redispatch a settled approval", async () => {
		const { approval, client, settle, dispatches, execution, request } =
			await parkForPolicyApproval();
		expect(execution).toMatchObject({
			status: "awaiting_approval",
			lineage: { runId: null },
		});
		expect(dispatches).toHaveLength(0);
		const approved = {
			...approval,
			status: "approved" as const,
			resolvedBy: "approver-1",
		};
		await settle(approved);
		expect((await client.gadgets.run(request)).execution).toMatchObject({
			id: execution.id,
			status: "queued",
			lineage: {
				runId: execution.id,
				workflowInstanceId: "wf-1",
				billingReservationId: "resv-1",
			},
		});
		await settle(approved);
		expect(dispatches).toMatchObject([
			{
				runId: execution.id,
				createdBy: "user:approver-1",
				params: { query: "newest" },
			},
		]);
		expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledTimes(1);
	});

	it.each([
		["rejected", "approval_rejected"],
		["approved", "billing_denied: monthly_allowance_exhausted"],
	] as const)(
		"settles a %s approval as denied without dispatch",
		async (status, error) => {
			const { approval, client, settle, dispatches, execution, seeded } =
				await parkForPolicyApproval();
			if (status === "approved") {
				mocks.authorizeRuntimeBudget.mockResolvedValueOnce(BILLING_DENIAL);
			}
			await settle({ ...approval, status });
			expect(
				await client.executions.get({ ...seeded, executionId: execution.id }),
			).toMatchObject({
				execution: {
					status: "denied",
					completedAt: expect.any(String),
					error: expect.stringContaining(error),
				},
			});
			expect(dispatches).toHaveLength(0);
		},
	);

	it("retries a failed dispatch with one deterministic run and can terminalize it", async () => {
		const { approval, settle, fail, dispatches, execution } =
			await parkForPolicyApproval(new Error("skill runtime unavailable"));
		const approved = { ...approval, status: "approved" as const };
		await expect(settle(approved)).rejects.toThrow("skill runtime unavailable");
		await expect(settle(approved)).rejects.toThrow("skill runtime unavailable");
		expect(dispatches).toHaveLength(2);
		expect(dispatches[0]).toMatchObject({
			runId: execution.id,
			idempotencyKey: expect.any(String),
		});
		expect(dispatches[1]).toMatchObject({
			runId: execution.id,
			idempotencyKey: dispatches[0]?.idempotencyKey,
		});

		const failed = await fail(
			approved,
			new Error("dispatch retries exhausted"),
		);
		expect(failed).toMatchObject({
			status: "failed",
			error: "dispatch retries exhausted",
			completedAt: expect.any(String),
		});
		expect(await fail(approved, "replay")).toBe(null);
	});

	it("leaves one pending approval for concurrent required runs with the same key", async () => {
		const { env, client, seeded } = await setupGadget();
		const bothWorkflowsStarted = Promise.withResolvers<void>();
		const create = vi.fn(async () => {
			if (create.mock.calls.length === 2) bothWorkflowsStarted.resolve();
			// Hold both calls here so neither can insert its receipt first.
			await bothWorkflowsStarted.promise;
		});
		const terminate = vi.fn().mockResolvedValue(undefined);
		const get = vi.fn().mockResolvedValue({ terminate });
		(env as Record<string, unknown>).APPROVAL_WORKFLOW = { create, get };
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
		const { rows: results } = await env.engine.query<{
			id: string;
			status: string;
			workflow_id: string;
		}>("SELECT id, status, workflow_id FROM tedi_approval_requests");
		expect(results.filter((row) => row.status === "pending")).toMatchObject([
			{ id: approvalRequestId },
		]);
		const cancelled = results.find((row) => row.status === "cancelled");
		expect(cancelled).toBeDefined();
		expect(get).toHaveBeenCalledExactlyOnceWith(cancelled?.workflow_id);
		expect(terminate).toHaveBeenCalledOnce();
	});

	it.each(["throws", "unbound"] as const)(
		"denies an app run without leaving a pending approval when workflow creation is %s",
		async (failure) => {
			const { env, dispatches, client, seeded } = await setupGadget();
			Object.assign(env, {
				APPROVAL_WORKFLOW:
					failure === "throws"
						? {
								create: vi
									.fn()
									.mockRejectedValue(new Error("workflow unavailable")),
							}
						: undefined,
			});
			const { execution } = await client.gadgets.run({
				...seeded,
				tediId: TEDI_ID,
				approvalMode: "required",
			});
			expect(execution).toMatchObject({
				status: "denied",
				policyDecision: {
					reasons: [
						"The app run could not start because the approval workflow is unavailable.",
					],
				},
				lineage: { approvalRequestId: null, runId: null },
			});
			expect(dispatches).toHaveLength(0);

			const { data } = await listApprovalRequests(env.db, {
				orgId: "org-1",
				actionType: "os_gadget_execution",
			});
			if (failure === "throws") {
				expect(data).toMatchObject([
					{
						status: "cancelled",
						payload: { executionId: execution.id },
					},
				]);
			} else {
				expect(data).toEqual([]);
			}
		},
	);

	it("cannot bypass explicitly required approval by reusing a policy-mode key", async () => {
		const { client, dispatches, seeded } = await setupGadget();
		const request = {
			...seeded,
			tediId: TEDI_ID,
			idempotencyKey: "shared-key",
		};
		const policyRun = await client.gadgets.run(request);
		expect(policyRun.execution.status).toBe("queued");
		const { execution } = await client.gadgets.run({
			...request,
			approvalMode: "required",
		});
		expect(execution).toMatchObject({
			status: "awaiting_approval",
			lineage: { runId: null, approvalRequestId: expect.any(String) },
		});
		expect(execution.id).not.toBe(policyRun.execution.id);
		expect(dispatches).toHaveLength(1);
		expect(mocks.authorizeRuntimeBudget).toHaveBeenCalledTimes(1);
		// A parked run gives the tedi no Workspace role.
		expect(mocks.ensureWorkspaceTediRole).toHaveBeenCalledTimes(1);
	});
});
