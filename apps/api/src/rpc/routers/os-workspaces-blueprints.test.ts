import { organizationMembers } from "@tedix/db/schema/organization-members";
import { skillEntries } from "@tedix/db/schema/cognitive";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import * as calendarAccounts from "../../services/calendar-coordinator/credentials";
import * as namedVault from "./connections/connection-candidates";
/**
 * Blueprint routes end to end against the D1 facade: tenant binding, the
 * publish and catalog gates, dependency preflight, export/import, upgrades and
 * saving a workspace as a blueprint.
 */
import {
	osGadgetCode,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { createDbQueryClient } from "@tedix/db/query-client";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createRouterClient } from "@orpc/server";
import { osWorkspacesContractRouter } from "./os-workspaces";
import {
	apiKeyContext,
	clients,
	userContext,
} from "./__tests__/os-workspaces-env";

// Lookups outside the blueprint store are mocked per test; D1 stays real.
const mocks = vi.hoisted(() => ({
	authorizeRuntimeBudget: vi.fn(),
	createApprovalRequest: vi.fn(),
	getApprovalRequestById: vi.fn(),
	getPolicyPackBySlugForOrganization: vi.fn(),
	getRuntimeProfileById: vi.fn(),
	getSkillEntryBySlug: vi.fn(),
	resolveConnectionAvailability: vi.fn(),
	getTediById: vi.fn(),
	getTediBySlug: vi.fn(),
	getTediOrganizationId: vi.fn(),
	getWorkItemById: vi.fn(),
	resolveWorkItemExecutionPreflight: vi.fn(),
	authorizeDerivedOutputSources: vi.fn().mockResolvedValue(true),
	createSkillFromInput: vi.fn(),
	createTediForBlueprintSteward: vi.fn(),
	ensureWorkspaceTediRole: vi.fn(),
	getTediByIdForOrganization: vi.fn(),
}));

// Tedi identity provisioning and skill validation have their own suites; here
// they only need to report what a blueprint install asked them to create.
vi.mock("./tedis/create", async (importOriginal) => ({
	...(await importOriginal<typeof import("./tedis/create")>()),
	createTediForBlueprintSteward: mocks.createTediForBlueprintSteward,
}));
vi.mock("../../services/os-workspace-tedi-role", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../services/os-workspace-tedi-role")
	>()),
	ensureWorkspaceTediRole: mocks.ensureWorkspaceTediRole,
}));
vi.mock("./cognitive-skill-shared", async (importOriginal) => ({
	...(await importOriginal<typeof import("./cognitive-skill-shared")>()),
	createSkillFromInput: mocks.createSkillFromInput,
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
	getTediByIdForOrganization: mocks.getTediByIdForOrganization,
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

/** Requirements that declare nothing; spread and override what a case needs. */
const NO_REQUIREMENTS = {
	version: 1 as const,
	skills: [],
	connections: [],
	policies: [],
	runtime: null,
	layout: null,
	outputs: [],
};

// A skill and templated steward a blueprint carries as source.
const STEWARD_ID = "4c1d5e0a-7a43-4f0e-9b6a-2f1f4b6d9e01";
const SKILL_ID = "8f2b6c1e-3d4a-4b5c-8d6e-7f8a9b0c1d2e";
const CARRIED_SKILL = {
	role: "flow" as const,
	slug: "community-review",
	title: "Community review",
	content: "---\nname: community-review\n---\n# Review new posts",
	files: { "scripts/workflow.ts": "export default async () => ({})" },
};
const CARRIED_STEWARD = {
	tediSlug: "reviewer",
	template: { name: "Reviewer" },
};

/** Nothing local holds the carried names; installs report what they created. */
function mockCarriedInstall() {
	mocks.getTediBySlug.mockReset().mockResolvedValue(null);
	mocks.getSkillEntryBySlug.mockReset().mockResolvedValue(null);
	mocks.ensureWorkspaceTediRole.mockReset().mockResolvedValue(true);
	mocks.getTediByIdForOrganization.mockReset().mockResolvedValue(null);
	mocks.createTediForBlueprintSteward
		.mockReset()
		.mockResolvedValue({ id: STEWARD_ID, slug: "reviewer" });
	mocks.createSkillFromInput
		.mockReset()
		.mockImplementation(async (_context, _org, input) => ({
			entry: {
				id: SKILL_ID,
				tediId: input.tediId ?? null,
				revision: 1,
				lifecycleState: "draft",
			},
			warnings: [],
		}));
}

/** The stored definition JSON, which shows keys zod strips from responses. */
async function storedDefinition(
	c: ReturnType<typeof clients>,
	blueprintId: string,
): Promise<string> {
	const row = (await c.env.DB.prepare(
		"SELECT definition FROM os_blueprint_revisions WHERE blueprint_id = ?",
	)
		.bind(blueprintId)
		.first()) as { definition: string };
	return row.definition;
}

/** An org-1 member who may also create and update tedis. */
function installer(
	c: ReturnType<typeof clients>,
	permissions = ["settings:manage", "tedis:create", "tedis:update"],
) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: userContext({ env: c.env, organizationId: "org-1", permissions }),
	});
}

describe("blueprints", () => {
	let c: ReturnType<typeof clients>;
	beforeEach(() => {
		c = clients();
	});

	it.each([false, true])(
		"creates declared outputs and slot bindings (gallery=%s)",
		async (gallery) => {
			const owner = gallery ? c.org2 : c.org1;
			const { blueprint } = await owner.blueprints.create({
				name: "Output kit",
			});
			const outputs = [
				{
					gadget: "Editor",
					kind: "document" as const,
					title: "Notes",
					slot: "notes",
				},
				{
					gadget: "Editor",
					kind: "sheet" as const,
					title: "Data",
					slot: "data",
				},
				{ gadget: "Editor", kind: "presentation" as const, title: "Deck" },
			];
			await owner.blueprints.revise({
				blueprintId: blueprint.id,
				definition: {
					gadgets: [
						{
							name: "Editor",
							manifest: {
								entry: "editor.ts",
								capabilities: [],
								resourceGrants: [
									{ slot: "notes", operations: ["outputs.read"] },
								],
							},
						},
					],
					requirements: { ...NO_REQUIREMENTS, outputs },
				},
			});
			await owner.blueprints.publish({ blueprintId: blueprint.id });
			if (gallery)
				await owner.blueprints.setVisibility({
					blueprintId: blueprint.id,
					visibility: "catalog",
				});
			const result = gallery
				? await c.org1.blueprints.instantiateFromGallery({
						blueprintId: blueprint.id,
						workspaceName: "Output team",
					})
				: await c.org1.blueprints.instantiate({
						blueprintId: blueprint.id,
						workspaceName: "Output team",
					});
			expect(result.resources.map((resource) => resource.slot)).toEqual([
				"notes",
				"data",
				"output_3",
			]);
			for (const [index, declaration] of outputs.entries()) {
				const resource = result.resources[index]!;
				expect(resource).toMatchObject({
					organizationId: "org-1",
					workspaceId: result.workspace.id,
					providerId: "tedix",
					resourceType: "output",
					metadata: { gadgetId: result.gadgets[0]!.gadget.id },
				});
				const { output, currentRevision } = await c.org1.outputs.get({
					outputId: resource.providerResourceId,
				});
				expect(output).toMatchObject({
					workspaceId: result.workspace.id,
					kind: declaration.kind,
					title: declaration.title,
				});
				expect(currentRevision).toMatchObject({
					revision: 1,
					content: { kind: declaration.kind },
				});
				await expect(
					c.org2.outputs.get({ outputId: output.id }),
				).rejects.toMatchObject({ code: "NOT_FOUND" });
			}
		},
	);

	it("drafts, revises with CAS, and publishes the current revision", async () => {
		const { blueprint } = await c.org1.blueprints.create({
			name: "Sales Pod",
		});
		expect(blueprint).toMatchObject({
			status: "draft",
			currentRevisionId: null,
		});

		await expect(
			c.org1.blueprints.publish({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const revised = await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [{ name: "CRM", manifest: { entry: "crm.ts" } }],
			},
			expectedRevision: 0,
		});
		expect(revised.revision).toMatchObject({ revision: 1, publishedAt: null });
		expect(revised.blueprint.currentRevisionId).toBe(revised.revision.id);

		await expect(
			c.org1.blueprints.revise({
				blueprintId: blueprint.id,
				definition: { gadgets: [] },
				expectedRevision: 0,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 0, currentRevision: 1 },
		});

		const second = await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: { gadgets: [] },
		});
		const history = await c.org1.blueprints.revisions({
			blueprintId: blueprint.id,
		});
		expect(history.revisions.map((row) => row.revision)).toEqual([2, 1]);
		expect(history.currentRevisionId).toBe(second.revision.id);
		expect(history.revisions[0]).not.toHaveProperty("definition");
		await expect(
			c.org2.blueprints.revisions({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		const published = await c.org1.blueprints.publish({
			blueprintId: blueprint.id,
		});
		expect(published.blueprint.status).toBe("published");
		expect(published.revision.publishedAt).toEqual(expect.any(String));

		// Cross-tenant reads and writes stay closed.
		await expect(
			c.org2.blueprints.get({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.blueprints.revise({
				blueprintId: blueprint.id,
				definition: { gadgets: [] },
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await expect(
			c.org1.blueprints.create({ name: "Sales Pod" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const listed = await c.org1.blueprints.list({ status: "published" });
		expect(listed.items).toHaveLength(1);

		await expect(
			c.org1.blueprints.delete({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			c.org2.blueprints.archive({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.org1.blueprints.setVisibility({
			blueprintId: blueprint.id,
			visibility: "catalog",
		});
		await expect(
			c.org1.blueprints.archive({ blueprintId: blueprint.id }),
		).resolves.toMatchObject({
			blueprint: { status: "archived", visibility: "org" },
		});
		await expect(
			c.org1.blueprints.restore({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await createDbQueryClient(c.env.DB)
			.update(organizationMembers)
			.set({ role: "owner", userId: "human-1", kind: "human" })
			.where(eq(organizationMembers.id, "member-1"));
		await c.org1.blueprints.archive({ blueprintId: blueprint.id });
		expect(
			(await c.org1.blueprints.restore({ blueprintId: blueprint.id }))
				.blueprint,
		).toMatchObject({
			status: "published",
			visibility: "catalog",
			currentRevisionId: second.revision.id,
		});
		await c.org1.blueprints.archive({ blueprintId: blueprint.id });
		await expect(
			c.org1.blueprints.delete({ blueprintId: blueprint.id }),
		).resolves.toEqual({ deleted: true });
		await expect(
			c.org1.blueprints.get({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("instantiates a published revision as a workspace with pinned provenance", async () => {
		const { blueprint } = await c.org1.blueprints.create({ name: "Sales Pod" });

		// A draft conflicts with the published-state requirement.
		await expect(
			c.org1.blueprints.instantiate({
				blueprintId: blueprint.id,
				workspaceName: "Sales EU",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [
					{
						name: "CRM",
						manifest: { entry: "crm.ts", capabilities: ["email:read"] },
					},
					{
						name: "Pipeline",
						manifest: { entry: "pipe.ts", capabilities: [] },
					},
				],
			},
		});
		const published = await c.org1.blueprints.publish({
			blueprintId: blueprint.id,
		});

		const instantiated = await c.org1.blueprints.instantiate({
			blueprintId: blueprint.id,
			workspaceName: "Sales EU",
			description: "EU pod",
		});
		expect(instantiated.workspace).toMatchObject({
			name: "Sales EU",
			sourceBlueprintId: blueprint.id,
			sourceBlueprintRevisionId: published.revision.id,
			createdByKind: "user",
		});
		expect(instantiated.revision.id).toBe(published.revision.id);
		expect(instantiated.preflight).toMatchObject({
			status: "not_configured",
			instantiateAllowed: true,
			decisions: [],
		});
		expect(instantiated.gadgets).toHaveLength(2);
		const crm = instantiated.gadgets.find((g) => g.gadget.name === "CRM");
		expect(crm?.revision).toMatchObject({
			revision: 1,
			manifest: { entry: "crm.ts", capabilities: ["email:read"] },
		});
		expect(crm?.gadget.currentRevisionId).toBe(crm?.revision.id);

		// A taken workspace name fails CONFLICT and materializes nothing new.
		await expect(
			c.org1.blueprints.instantiate({
				blueprintId: blueprint.id,
				workspaceName: "Sales EU",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const workspaces = await c.org1.workspaces.list({});
		expect(workspaces.items).toHaveLength(1);

		// Cross-tenant blueprints are unreachable.
		await expect(
			c.org2.blueprints.instantiate({
				blueprintId: blueprint.id,
				workspaceName: "Sales EU",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("blueprint dependency preflight", () => {
	let c: ReturnType<typeof clients>;

	// The `skill_entries` fields preflight reads.
	const SKILL = {
		id: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
		slug: "lead-triage",
		revision: 4,
		lifecycleState: "active",
		files: { "scripts/workflow.ts": "export default async () => ({})" },
	};

	function requirements(overrides: Record<string, unknown> = {}) {
		return {
			...NO_REQUIREMENTS,
			skills: [
				{
					role: "skill" as const,
					skillId: SKILL.id,
					slug: SKILL.slug,
					revision: SKILL.revision,
					workflowSha256: null,
				},
			],
			...overrides,
		};
	}

	/** A published one-gadget blueprint in org-1 carrying `requirements`. */
	async function publishPinned(
		definitionRequirements: Record<string, unknown>,
		name = "Sales Pod",
	): Promise<string> {
		const { blueprint } = await c.org1.blueprints.create({ name });
		await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [
					{ name: "CRM", manifest: { entry: "crm.ts", capabilities: [] } },
				],
				requirements: definitionRequirements,
			},
		});
		await c.org1.blueprints.publish({ blueprintId: blueprint.id });
		return blueprint.id;
	}

	beforeEach(() => {
		c = clients();
		mocks.getSkillEntryBySlug.mockReset();
		mocks.getPolicyPackBySlugForOrganization.mockReset();
		mocks.resolveConnectionAvailability.mockReset();
		mocks.authorizeDerivedOutputSources.mockReset().mockResolvedValue(true);
	});

	it("checks layout and output declarations against the gadgets the same revision declares", async () => {
		const blueprintId = await publishPinned(
			requirements({
				skills: [],
				layout: {
					columns: 12,
					placements: [
						{ gadget: "CRM", column: 1, row: 1, width: 6, height: 1 },
					],
				},
				outputs: [{ gadget: "CRM", kind: "sheet", title: "Pipeline" }],
			}),
		);
		const ok = await c.org1.blueprints.preflight({ blueprintId });
		expect(ok.preflight.status).toBe("ready");
		expect(ok.preflight.decisions.map((d) => [d.kind, d.verdict])).toEqual([
			["layout", "allowed"],
			["output", "allowed"],
		]);

		const strayId = await publishPinned(
			requirements({
				skills: [],
				layout: {
					columns: 4,
					placements: [
						{ gadget: "CRM", column: 1, row: 1, width: 2, height: 1 },
						{ gadget: "Ghost", column: 3, row: 1, width: 1, height: 1 },
					],
				},
				outputs: [{ gadget: "Ghost", kind: "document", title: "Notes" }],
			}),
			"Stray Pod",
		);
		const stray = await c.org1.blueprints.preflight({ blueprintId: strayId });
		expect(stray.preflight.status).toBe("blocked");
		expect(stray.preflight.decisions.map((d) => d.verdict)).toEqual([
			"incompatible",
			"incompatible",
		]);
	});

	it("reports an unconnected connection as consent_required WITHOUT blocking instantiation", async () => {
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: false,
			cause: "no_token",
			reason: "no active tenant connection satisfies the requested scopes",
		});
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		const blueprintId = await publishPinned(
			requirements({
				connections: [
					{ providerId: "gmail", tokenScope: "tenant", scopes: ["gmail.send"] },
				],
			}),
		);

		const { preflight } = await c.org1.blueprints.preflight({ blueprintId });
		expect(preflight.status).toBe("needs_consent");
		expect(preflight.instantiateAllowed).toBe(true);
		expect(preflight.blockingReasons).toEqual([]);
		expect(preflight.consentReasons).toHaveLength(1);
		expect(
			preflight.decisions.find((d) => d.kind === "connection"),
		).toMatchObject({ subject: "gmail", verdict: "consent_required" });

		// A platform gap no consent repairs stays `missing`, still non-blocking.
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: false,
			cause: "provider_unregistered",
			reason: "connection provider gmail is not registered with Descope",
		});
		const unregistered = await c.org1.blueprints.preflight({ blueprintId });
		expect(unregistered.preflight.status).toBe("needs_consent");
		expect(unregistered.preflight.instantiateAllowed).toBe(true);
		expect(
			unregistered.preflight.decisions.find((d) => d.kind === "connection"),
		).toMatchObject({ verdict: "missing" });
	});

	it("materializes only canonical personal calendar bindings and checks them again at install", async () => {
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: true,
			cause: "connected",
			reason: "connected",
		});
		const instanceId = "00000000-0000-4000-8000-000000000003";
		const root = "https://www.googleapis.com/auth/calendar";
		vi.spyOn(calendarAccounts, "supportedCalendarAccounts").mockResolvedValue([
			{
				providerId: "google-drive",
				connectionInstanceId: instanceId,
				adapter: "google",
			},
		] as never);
		const listCalendars = vi
			.fn()
			.mockResolvedValue([{ id: "calendar-a", canRead: true, canWrite: true }]);
		vi.spyOn(calendarAccounts, "resolveCalendarAdapter").mockResolvedValue({
			adapter: { listCalendars },
		} as never);
		vi.spyOn(namedVault, "fetchNamedConnection").mockResolvedValue({
			id: "grant",
			tokenSub: "subject",
			scopes: [root],
			accessToken: "secret",
		});
		const blueprintId = await publishPinned(
			requirements({
				resources: [
					{
						slot: "calendar",
						providerId: "google-drive",
						tokenScope: "user",
						scopes: [`${root}.events`, `${root}.calendarlist.readonly`],
						resourceType: "calendar",
						label: "Calendar",
					},
				],
			}),
			"Personal Calendar Pod",
		);
		const resourceBindings = [
			{
				slot: "calendar",
				selection: {
					providerId: "google-drive",
					connectionScope: "user" as const,
					connectionInstanceId: instanceId,
					resourceType: "calendar",
					providerResourceId: "calendar-a",
					name: "Calendar",
					requiredScopes: [],
					metadata: {},
				},
			},
		];
		const result = await c.org1.blueprints.instantiate({
			blueprintId,
			workspaceName: "Personal calendar workspace",
			resourceBindings,
		});
		expect(result.resources[0]).toMatchObject({
			personalOwnerUserId: "user-1",
			connectionInstanceId: instanceId,
			providerAccess: { canRead: true, canWrite: true },
			requiredScopes: [root],
		});
		const listed = await c.org1.resources.list({
			workspaceId: result.workspace.id,
		});
		expect(listed.items[0]).toMatchObject({
			personalOwnerUserId: "user-1",
			connectionInstanceId: instanceId,
			providerAccess: { canRead: true, canWrite: true },
		});
		listCalendars.mockResolvedValue([]);
		await expect(
			c.org1.blueprints.preflight({ blueprintId, resourceBindings }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.org1.blueprints.instantiate({
				blueprintId,
				workspaceName: "Invalid",
				resourceBindings,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		vi.mocked(namedVault.fetchNamedConnection).mockRestore();
		vi.mocked(calendarAccounts.resolveCalendarAdapter).mockRestore();
		vi.mocked(calendarAccounts.supportedCalendarAccounts).mockRestore();
	});

	it("records the resolution as workspace provenance and refuses a blocked pin atomically", async () => {
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		const blueprintId = await publishPinned(requirements());

		const instantiated = await c.org1.blueprints.instantiate({
			blueprintId,
			workspaceName: "Sales EU",
		});
		// Persisted, then read back through the workspace read path.
		const readBack = await c.org1.workspaces.get({
			workspaceId: instantiated.workspace.id,
		});
		expect(readBack.workspace.instantiationPreflight).toEqual(
			instantiated.preflight,
		);
		expect(
			readBack.workspace.instantiationPreflight?.decisions[0],
		).toMatchObject({
			kind: "skill",
			verdict: "allowed",
			resolvedPin: { revision: 4 },
		});
		// Per-gadget lineage points at the exact declaring revision.
		expect(instantiated.gadgets[0]?.gadget.sourceBlueprintRevisionId).toBe(
			instantiated.revision.id,
		);

		// The pin then moves. Instantiation refuses and writes nothing.
		mocks.getSkillEntryBySlug.mockResolvedValue({ ...SKILL, revision: 9 });
		await expect(
			c.org1.blueprints.instantiate({
				blueprintId,
				workspaceName: "Sales APAC",
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		const workspaces = await c.org1.workspaces.list({});
		expect(workspaces.items.map((item) => item.name)).toEqual(["Sales EU"]);
	});
});

describe("blueprint gallery", () => {
	let c: ReturnType<typeof clients>;
	beforeEach(() => {
		c = clients();
	});

	/** org-2 publishes a one-gadget blueprint to the cross-organization catalog. */
	async function publishGalleryBlueprint(name = "Sales Pod"): Promise<string> {
		const { blueprint } = await c.org2.blueprints.create({
			name,
			description: "Shared sales pod",
		});
		await c.org2.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [
					{
						name: "CRM",
						manifest: { entry: "crm.ts", capabilities: ["email:read"] },
					},
				],
			},
		});
		await c.org2.blueprints.publish({ blueprintId: blueprint.id });
		await c.org2.blueprints.setVisibility({
			blueprintId: blueprint.id,
			visibility: "catalog",
		});
		return blueprint.id;
	}

	it("gates visibility on publish and binds the write to the owning tenant", async () => {
		const { blueprint } = await c.org1.blueprints.create({ name: "Draft Pod" });
		expect(blueprint.visibility).toBe("org");

		await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: { gadgets: [] },
		});

		await expect(
			c.org1.blueprints.setVisibility({
				blueprintId: blueprint.id,
				visibility: "catalog",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		await c.org1.blueprints.publish({ blueprintId: blueprint.id });

		// Another tenant cannot flip the flag on a blueprint it does not own.
		await expect(
			c.org2.blueprints.setVisibility({
				blueprintId: blueprint.id,
				visibility: "catalog",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		const updated = await c.org1.blueprints.setVisibility({
			blueprintId: blueprint.id,
			visibility: "catalog",
		});
		expect(updated.blueprint.visibility).toBe("catalog");
	});

	it("serves a typed sheet slot of a catalog app starter across organizations", async () => {
		const sheetApp = {
			name: "Dashboard",
			manifest: {
				entry: "tedix:runtime/v1",
				capabilities: [],
				resourceGrants: [{ slot: "rows", operations: ["outputs.read"] }],
			},
			files: {
				"client.js": "export {};",
				"server.js": "export default {};",
			},
		};
		const requirements = (extra: Record<string, unknown> = {}) => ({
			...NO_REQUIREMENTS,
			resources: [
				{
					slot: "rows",
					providerId: "tedix",
					tokenScope: "tenant",
					scopes: [],
					resourceType: "output",
					label: "Rows sheet",
				},
			],
			...extra,
		});
		async function publish(
			name: string,
			definition: Record<string, unknown>,
			visibility: "org" | "catalog" = "catalog",
		) {
			const { blueprint } = await c.org2.blueprints.create({ name });
			await c.org2.blueprints.revise({
				blueprintId: blueprint.id,
				definition: definition as never,
			});
			await c.org2.blueprints.publish({ blueprintId: blueprint.id });
			if (visibility === "catalog")
				await c.org2.blueprints.setVisibility({
					blueprintId: blueprint.id,
					visibility,
				});
			return blueprint.id;
		}

		const starterId = await publish("Sheet Dashboard", {
			gadgets: [sheetApp],
			requirements: requirements(),
		});
		const { starter } = await c.org1.blueprints.galleryStarter({
			blueprintId: starterId,
		});
		expect(starter).toEqual({
			id: starterId,
			name: "Sheet Dashboard",
			description: null,
			organizationName: "Second Org",
			featured: false,
			publishedAt: expect.any(String),
			app: sheetApp,
			resources: [
				{ slot: "rows", label: "Rows sheet", resourceType: "output" },
			],
		});
		expect(JSON.stringify(starter)).not.toContain("org-2");

		const privateId = await publish(
			"Private Dashboard",
			{ gadgets: [sheetApp], requirements: requirements() },
			"org",
		);
		await expect(
			c.org1.blueprints.galleryStarter({ blueprintId: privateId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		// Not a one-app starter: two apps, a Work grant with no declared slot, a
		// pinned skill, a non-runtime editor.
		const workGrant = { slot: "area", operations: ["work.read"] };
		const workspaceTemplates = [
			{ gadgets: [sheetApp, { ...sheetApp, name: "Second" }] },
			{
				gadgets: [
					{
						...sheetApp,
						manifest: { ...sheetApp.manifest, resourceGrants: [workGrant] },
					},
				],
				requirements: requirements({ resources: [] }),
			},
			{
				gadgets: [sheetApp],
				requirements: requirements({
					skills: [
						{
							role: "skill",
							skillId: crypto.randomUUID(),
							slug: "lead-triage",
							revision: 1,
							workflowSha256: null,
						},
					],
				}),
			},
			{
				gadgets: [
					{
						name: "Doc editor",
						manifest: {
							entry: "tedix:runtime/v1",
							capabilities: [],
							config: { version: 1, settings: { editor: "document-v4" } },
						},
					},
				],
			},
		];
		for (const [index, definition] of workspaceTemplates.entries()) {
			const blueprintId = await publish(`Workspace ${index}`, definition);
			await expect(
				c.org1.blueprints.galleryStarter({ blueprintId }),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		}
	});

	it("lets only a platform admin curate the Featured set", async () => {
		const blueprintId = await publishGalleryBlueprint();
		// The owning organization, another tenant and an ordinary key cannot.
		for (const client of [c.org2, c.org1, c.machine]) {
			await expect(
				client.blueprints.setFeatured({ blueprintId, featured: true }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		const platform = createRouterClient(osWorkspacesContractRouter, {
			context: apiKeyContext({
				env: c.env,
				organizationId: "org-1",
				scopes: ["platform:admin"],
			}),
		});
		const featured = await platform.blueprints.setFeatured({
			blueprintId,
			featured: true,
		});
		expect(featured.item).toMatchObject({ id: blueprintId, featured: true });
		expect((await c.org1.blueprints.gallery({})).items[0]?.featured).toBe(true);

		// A blueprint outside the catalog cannot be featured.
		await c.org2.blueprints.setVisibility({ blueprintId, visibility: "org" });
		await expect(
			platform.blueprints.setFeatured({ blueprintId, featured: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	describe("skills and a steward carried as source", () => {
		const asset = CARRIED_SKILL;

		async function publishCarryingBlueprint(): Promise<string> {
			const { blueprint } = await c.org2.blueprints.create({
				name: "Community review",
			});
			await c.org2.blueprints.revise({
				blueprintId: blueprint.id,
				definition: {
					gadgets: [],
					skills: [asset],
					requirements: { ...NO_REQUIREMENTS, steward: CARRIED_STEWARD },
				},
			});
			await c.org2.blueprints.publish({ blueprintId: blueprint.id });
			await c.org2.blueprints.setVisibility({
				blueprintId: blueprint.id,
				visibility: "catalog",
			});
			return blueprint.id;
		}

		beforeEach(mockCarriedInstall);

		it("creates the steward and records the skill as its draft in the importing organization", async () => {
			const sourceId = await publishCarryingBlueprint();

			// Installing creates a tedi, so publish authority alone is not enough.
			await expect(
				c.org1.blueprints.instantiateFromGallery({
					blueprintId: sourceId,
					workspaceName: "Reviews",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.createTediForBlueprintSteward).not.toHaveBeenCalled();
			expect(mocks.createSkillFromInput).not.toHaveBeenCalled();

			const admin = installer(c);
			const result = await admin.blueprints.instantiateFromGallery({
				blueprintId: sourceId,
				workspaceName: "Reviews",
			});
			expect(
				result.preflight.decisions.map(({ kind, subject, verdict }) => [
					kind,
					subject,
					verdict,
				]),
			).toEqual([
				["assignment", "steward:reviewer", "allowed"],
				["skill", "flow:community-review", "allowed"],
			]);
			expect(mocks.createTediForBlueprintSteward).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ name: "Reviewer", slug: "reviewer" }),
			);
			expect(mocks.createSkillFromInput).toHaveBeenCalledWith(
				expect.anything(),
				"org-1",
				expect.objectContaining({
					slug: asset.slug,
					content: asset.content,
					files: asset.files,
					tediId: STEWARD_ID,
				}),
			);
			expect(mocks.createSkillFromInput.mock.calls[0]![2]).not.toHaveProperty(
				"lifecycleState",
			);
			// The steward runs in the new workspace, which lists the skill.
			expect(mocks.ensureWorkspaceTediRole).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					organizationId: "org-1",
					workspaceId: result.workspace.id,
					tediId: STEWARD_ID,
				}),
			);
			const linked = await admin.resources.list({
				workspaceId: result.workspace.id,
			});
			expect(linked.items).toEqual([
				expect.objectContaining({
					resourceType: "skill",
					providerResourceId: SKILL_ID,
				}),
			]);
		});

		it("refuses a slug a different local skill already uses, creating nothing", async () => {
			const sourceId = await publishCarryingBlueprint();
			mocks.getSkillEntryBySlug.mockResolvedValue({
				id: "local-skill",
				revision: 4,
				lifecycleState: "active",
				content: "# A different procedure",
				files: null,
			});

			await expect(
				c.org1.blueprints.instantiateFromGallery({
					blueprintId: sourceId,
					workspaceName: "Reviews",
				}),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
			expect(mocks.createTediForBlueprintSteward).not.toHaveBeenCalled();
			expect(mocks.createSkillFromInput).not.toHaveBeenCalled();
		});

		it("saves a workspace's linked skill as source without its tenant row identities", async () => {
			// org-2's skill, owned by its tedi and linked to the workspace it saves.
			const SOURCE_TEDI_ID = "0b6f3a52-91c4-4e8e-8d1f-5a7c2e9b4d10";
			const SOURCE_SKILL_ID = "6e0d2b7a-48f1-4c3e-9a5b-1d2c3e4f5a6b";
			const { workspace } = await c.org2.workspaces.create({
				name: "Community reviews",
			});
			await c.env.DB.exec(schemaDdl(skillEntries));
			const db = createDbQueryClient(c.env.DB);
			await db.insert(skillEntries).values({
				id: SOURCE_SKILL_ID,
				organizationId: "org-2",
				tediId: SOURCE_TEDI_ID,
				title: asset.title,
				slug: asset.slug,
				content: asset.content,
				files: asset.files,
				lifecycleState: "active",
				revision: 3,
			});
			await db.insert(osWorkspaceResources).values({
				id: crypto.randomUUID(),
				organizationId: "org-2",
				workspaceId: workspace.id,
				providerId: "tedix",
				connectionScope: "tenant",
				resourceType: "skill",
				providerResourceId: SOURCE_SKILL_ID,
				name: asset.title,
				createdByKind: "user",
				createdById: "user-2",
			});
			mocks.getTediByIdForOrganization.mockImplementation(
				async (_db, id, organizationId) =>
					id === SOURCE_TEDI_ID && organizationId === "org-2"
						? {
								id: SOURCE_TEDI_ID,
								slug: "reviewer",
								name: "Reviewer",
								displayName: null,
								personality: null,
							}
						: undefined,
			);

			const saved = await c.org2.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Community review",
			});
			expect(saved.revision.definition.skills).toEqual([asset]);
			expect(saved.revision.definition.requirements?.steward).toEqual(
				CARRIED_STEWARD,
			);
			const serialized = JSON.stringify(saved.revision.definition);
			expect(serialized).not.toContain(SOURCE_SKILL_ID);
			expect(serialized).not.toContain(SOURCE_TEDI_ID);
		});

		describe("a steward the installer chooses", () => {
			const BOUND_ID = "2b7e4f10-9c3d-4e5a-8b6f-1a2c3d4e5f60";
			// Binding creates no tedi, so tedi-create authority is not needed.
			const builder = () => installer(c, ["settings:manage", "tedis:update"]);

			function destinationTedi(row: Record<string, unknown>) {
				mocks.getTediByIdForOrganization.mockImplementation(
					async (_db, id: string, organizationId: string) =>
						id === BOUND_ID && organizationId === "org-1"
							? {
									id,
									slug: "community-scout",
									name: "Community scout",
									status: "active",
									...row,
								}
							: undefined,
				);
			}

			beforeEach(() => {
				// A same-slug local tedi must not win over the installer's choice.
				mocks.getTediBySlug.mockResolvedValue({
					id: "5d9a1c2e-0000-4000-8000-000000000001",
					slug: "reviewer",
					status: "active",
				});
				destinationTedi({ scope: "organization", ownerUserId: null });
			});

			it("binds an existing destination tedi as steward and owner of the carried skill", async () => {
				const sourceId = await publishCarryingBlueprint();

				const result = await builder().blueprints.instantiateFromGallery({
					blueprintId: sourceId,
					workspaceName: "Reviews",
					stewardTediId: BOUND_ID,
				});

				expect(result.preflight.decisions[0]).toMatchObject({
					kind: "assignment",
					subject: "steward:reviewer",
					verdict: "allowed",
					declaredPin: { id: BOUND_ID },
					resolvedPin: { id: BOUND_ID },
				});
				expect(mocks.createTediForBlueprintSteward).not.toHaveBeenCalled();
				// The run identity is the skill's tedi: the destination's own.
				expect(mocks.createSkillFromInput).toHaveBeenCalledWith(
					expect.anything(),
					"org-1",
					expect.objectContaining({ slug: asset.slug, tediId: BOUND_ID }),
				);
				expect(mocks.ensureWorkspaceTediRole).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						organizationId: "org-1",
						workspaceId: result.workspace.id,
						tediId: BOUND_ID,
					}),
				);
				expect(result.installed.stewardTedi).toMatchObject({ created: false });
			});

			it("refuses another member's personal tedi or one outside this organization, creating nothing", async () => {
				const sourceId = await publishCarryingBlueprint();
				destinationTedi({ scope: "personal", ownerUserId: "user-2" });

				await expect(
					builder().blueprints.instantiateFromGallery({
						blueprintId: sourceId,
						workspaceName: "Reviews",
						stewardTediId: BOUND_ID,
					}),
				).rejects.toMatchObject({
					code: "UNPROCESSABLE_CONTENT",
					message: expect.stringContaining("another member's personal tedi"),
				});
				await expect(
					builder().blueprints.instantiateFromGallery({
						blueprintId: sourceId,
						workspaceName: "Reviews",
						stewardTediId: "7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2910",
					}),
				).rejects.toMatchObject({
					code: "UNPROCESSABLE_CONTENT",
					message: expect.stringContaining(
						"does not exist in this organization",
					),
				});
				expect(mocks.createTediForBlueprintSteward).not.toHaveBeenCalled();
				expect(mocks.createSkillFromInput).not.toHaveBeenCalled();
				expect(mocks.ensureWorkspaceTediRole).not.toHaveBeenCalled();
			});

			it("keeps the bound steward when an upgrade installs a carried skill", async () => {
				const { blueprint } = await c.org1.blueprints.create({
					name: "Bound reviews",
				});
				const requirements = { ...NO_REQUIREMENTS, steward: CARRIED_STEWARD };
				await c.org1.blueprints.revise({
					blueprintId: blueprint.id,
					definition: { gadgets: [], requirements },
				});
				await c.org1.blueprints.publish({ blueprintId: blueprint.id });
				const instantiated = await builder().blueprints.instantiate({
					blueprintId: blueprint.id,
					workspaceName: "Bound reviews",
					stewardTediId: BOUND_ID,
				});
				const revised = await c.org1.blueprints.revise({
					blueprintId: blueprint.id,
					definition: { gadgets: [], skills: [asset], requirements },
				});
				await c.org1.blueprints.publish({ blueprintId: blueprint.id });

				const applied = await builder().workspaces.decideBlueprintUpgrade({
					workspaceId: instantiated.workspace.id,
					decision: "apply",
					candidateRevisionId: revised.revision.id,
				});

				expect(applied.installed?.stewardTedi?.id).toBe(BOUND_ID);
				expect(mocks.createTediForBlueprintSteward).not.toHaveBeenCalled();
				expect(mocks.createSkillFromInput).toHaveBeenCalledWith(
					expect.anything(),
					"org-1",
					expect.objectContaining({ tediId: BOUND_ID }),
				);
			});
		});
	});

	it("copies the PARSED definition, so planted keys cannot cross the tenant boundary", async () => {
		const sourceId = await publishGalleryBlueprint("Planted Pod");
		// Plant keys the schema does not declare, directly in the source org's
		// stored revision — exactly what a malicious or buggy publisher writes.
		// zod strips them from the RESPONSE, so a wire-level assertion is blind
		// to this; only the importing org's ROW can show it.
		const planted = JSON.stringify({
			gadgets: [
				{ name: "CRM", manifest: { entry: "crm.ts", capabilities: [] } },
			],
			requirements: null,
			secretBundle: { apiKey: "sk_live_PLANTED" },
		});
		await c.env.DB.prepare(
			"UPDATE os_blueprint_revisions SET definition = ? WHERE blueprint_id = ?",
		)
			.bind(planted, sourceId)
			.run();

		const result = await c.org1.blueprints.instantiateFromGallery({
			blueprintId: sourceId,
			workspaceName: "Planted US",
		});

		// The copy belongs to the importing organization and stays private there.
		expect(result.blueprint).toMatchObject({
			organizationId: "org-1",
			visibility: "org",
		});
		expect(result.blueprint.id).not.toBe(sourceId);

		const copied = await storedDefinition(c, result.blueprint.id);
		expect(copied).not.toContain("secretBundle");
		expect(copied).not.toContain("sk_live_PLANTED");
		// The declared content still crossed intact.
		expect(JSON.parse(copied).gadgets[0].name).toBe("CRM");
	});

	it("keeps non-catalog and retracted blueprints unreachable across orgs", async () => {
		// A published but org-private blueprint from another org must 404.
		const { blueprint } = await c.org2.blueprints.create({
			name: "Private Pod",
		});
		await c.org2.blueprints.revise({
			blueprintId: blueprint.id,
			definition: { gadgets: [] },
		});
		await c.org2.blueprints.publish({ blueprintId: blueprint.id });
		await expect(
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: blueprint.id,
				workspaceName: "Exfil",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		const sourceId = await publishGalleryBlueprint();
		const gallery = await c.org1.blueprints.gallery({});
		expect(gallery.items.map((item) => item.id)).toEqual([sourceId]);
		const page = await c.org1.blueprints.galleryPage({ blueprintId: sourceId });
		expect(page.blueprint).toMatchObject({
			id: sourceId,
			apps: [{ name: "CRM" }],
		});
		// Neither surface exposes the publisher's tenant id or app internals.
		expect(JSON.stringify([gallery, page])).not.toMatch(
			/org-2|crm\.ts|email:read/,
		);

		await c.org2.blueprints.setVisibility({
			blueprintId: sourceId,
			visibility: "org",
		});
		await expect(
			c.org1.blueprints.galleryPage({ blueprintId: sourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: sourceId,
				workspaceName: "Sales US",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect((await c.org1.blueprints.gallery({})).items).toHaveLength(0);
		expect((await c.org1.workspaces.list({})).items).toHaveLength(0);
	});

	it("fails CONFLICT on a taken workspace name without leaving the copied blueprint behind", async () => {
		const sourceId = await publishGalleryBlueprint();
		await c.org1.workspaces.create({ name: "Sales US" });
		await expect(
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: sourceId,
				workspaceName: "Sales US",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			// The violation is attributed to the table that actually lost the race,
			// not renumbered as a blueprint-name collision.
			message: "A workspace with this name already exists in the organization",
		});
		// The copy and the workspace ride one D1 batch, so the rollback takes the
		// blueprint with it: no orphan is committed in the importing organization.
		expect((await c.org1.blueprints.list({})).items).toHaveLength(0);
	});

	it("never binds a foreign pin to a same-slug local row: it reports missing/denied and writes nothing", async () => {
		// org-2 publishes a blueprint pinning ITS OWN skill row by id+revision.
		const foreignSkillId = "5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c";
		const { blueprint } = await c.org2.blueprints.create({ name: "Ops Pod" });
		await c.org2.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [
					{ name: "CRM", manifest: { entry: "crm.ts", capabilities: [] } },
				],
				requirements: {
					...NO_REQUIREMENTS,
					skills: [
						{
							role: "skill",
							skillId: foreignSkillId,
							slug: "lead-triage",
							revision: 7,
							workflowSha256: null,
						},
					],
					policies: [
						{ scope: "organization", slug: "revenue-ops", version: 2 },
					],
				},
			},
		});
		await c.org2.blueprints.publish({ blueprintId: blueprint.id });
		await c.org2.blueprints.setVisibility({
			blueprintId: blueprint.id,
			visibility: "catalog",
		});

		// org-1 happens to own a DIFFERENT skill on the same slug — the exact
		// silent-bind hazard a slug-only reference would walk into — and does not
		// have the publisher's org-scoped policy pack at all.
		mocks.getSkillEntryBySlug.mockResolvedValue({
			id: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
			slug: "lead-triage",
			revision: 1,
			lifecycleState: "active",
			files: { "scripts/workflow.ts": "export default async () => ({})" },
		});
		mocks.getPolicyPackBySlugForOrganization.mockResolvedValue(null);

		const failure = await c.org1.blueprints
			.instantiateFromGallery({
				blueprintId: blueprint.id,
				workspaceName: "Ops US",
			})
			.catch((error: unknown) => error as { code: string; data?: unknown });
		expect(failure).toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		const preflight = (
			failure as { data: { preflight: { decisions: unknown[] } } }
		).data.preflight;
		expect(preflight).toMatchObject({
			status: "blocked",
			instantiateAllowed: false,
		});
		expect(preflight.decisions).toEqual([
			expect.objectContaining({
				kind: "skill",
				verdict: "denied",
				resolvedPin: expect.objectContaining({
					id: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
				}),
			}),
			expect.objectContaining({
				kind: "policy_pack",
				verdict: "missing",
				resolvedPin: null,
			}),
		]);
		// Resolution happened in the IMPORTING organization.
		expect(mocks.getSkillEntryBySlug).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			"lead-triage",
		);
		expect(mocks.getPolicyPackBySlugForOrganization).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			{ scope: "organization", slug: "revenue-ops", version: 2 },
		);
		// Nothing was created: no blueprint copy, no workspace, no gadget.
		expect((await c.org1.blueprints.list({})).items).toHaveLength(0);
		expect((await c.org1.workspaces.list({})).items).toHaveLength(0);
	});
});

describe("blueprint export and import", () => {
	let c: ReturnType<typeof clients>;

	beforeEach(() => {
		c = clients();
		mocks.getSkillEntryBySlug.mockReset();
		mocks.getPolicyPackBySlugForOrganization.mockReset();
		// Match the connected result from services/connection-availability.
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: true,
			cause: "connected",
			reason: "tenant connection is active",
		});
	});

	const DEFINITION = {
		gadgets: [
			{
				name: "CRM",
				manifest: { entry: "crm.ts", capabilities: ["email:read"] },
			},
		],
		requirements: {
			...NO_REQUIREMENTS,
			connections: [
				{ providerId: "gmail", tokenScope: "tenant", scopes: ["gmail.send"] },
			],
			outputs: [{ gadget: "CRM", kind: "sheet", title: "Pipeline" }],
		},
	};

	/** A published blueprint carrying DEFINITION, owned by the given client. */
	async function publish(
		client: ReturnType<typeof clients>["org1"],
		name = "Sales Pod",
		definition: Record<string, unknown> = DEFINITION,
	): Promise<string> {
		const { blueprint } = await client.blueprints.create({
			name,
			description: "Shared sales pod",
		});
		await client.blueprints.revise({
			blueprintId: blueprint.id,
			definition: definition as never,
		});
		await client.blueprints.publish({ blueprintId: blueprint.id });
		return blueprint.id;
	}

	it("projects an explicit allowlist: no principal, no tenant row identity beyond the origin, no adjacent state", async () => {
		const blueprintId = await publish(c.org1);
		// Adjacent state that MUST NOT travel, created for real beside the
		// blueprint: an instantiated workspace (which carries the org-specific
		// preflight envelope), a gadget, an execution receipt, and an output body.
		const instantiated = await c.org1.blueprints.instantiate({
			blueprintId,
			workspaceName: "Sales US",
		});
		mocks.getTediOrganizationId.mockResolvedValueOnce("org-1");
		const { execution } = await c.org1.gadgets.run({
			workspaceId: instantiated.workspace.id,
			gadgetId: instantiated.gadgets[0]!.gadget.id,
			tediId: "3d1a6a2e-8a4f-4b6e-9c1d-0f2e3a4b5c6d",
			capabilities: ["os-parity:undeclared"],
		});
		expect(execution.status).toBe("denied");
		const { output } = await c.org1.outputs.create({
			workspaceId: instantiated.workspace.id,
			kind: "document",
			title: "Private Brief",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "internal-only-body" }],
			},
		});

		const { export: envelope } = await c.org1.blueprints.export({
			blueprintId,
		});

		expect(envelope.definition).toEqual(DEFINITION);

		const serialized = JSON.stringify(envelope);
		// The caller's principal id (`user-1`, the Descope sub on the context) is
		// on both source rows and travels nowhere.
		expect(serialized).not.toContain("user-1");
		// No workspace, gadget, execution receipt, or output body.
		expect(serialized).not.toContain(instantiated.workspace.id);
		expect(serialized).not.toContain(execution.id);
		expect(serialized).not.toContain(output.id);
		expect(serialized).not.toContain("internal-only-body");
		// No instantiation evidence: it is org-specific and lives on the workspace.
		expect(serialized).not.toContain("instantiationPreflight");
		// The connection requirement names a provider and its scopes, never a token.
		expect(serialized).not.toMatch(/accessToken|refreshToken|Bearer |sk_/);
	});

	it("strips planted keys from the export and from a hostile envelope's imported row", async () => {
		const sourceId = await publish(c.org2, "Planted Pod");
		// Keys the schema does not declare, planted directly in the stored
		// revision. zod strips them from the RESPONSE, so only the exported
		// artifact and the imported row can show whether they crossed.
		await c.env.DB.prepare(
			"UPDATE os_blueprint_revisions SET definition = ? WHERE blueprint_id = ?",
		)
			.bind(
				JSON.stringify({
					gadgets: [
						{
							name: "CRM",
							manifest: {
								entry: "crm.ts",
								capabilities: [],
								apiKey: "sk_live_PLANTED_IN_MANIFEST",
							},
						},
					],
					requirements: null,
					secretBundle: { accessToken: "ya29.PLANTED_AT_ROOT" },
				}),
				sourceId,
			)
			.run();

		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		const serialized = JSON.stringify(envelope);
		expect(serialized).not.toContain("secretBundle");
		expect(serialized).not.toContain("PLANTED");
		expect(envelope.definition.gadgets[0]).toEqual({
			name: "CRM",
			manifest: { entry: "crm.ts", capabilities: [] },
		});

		// A caller can plant keys beside the definition its digest describes, so
		// digest verification passes; only the parsed definition may persist.
		const imported = await c.org1.blueprints.import({
			export: {
				...envelope,
				definition: {
					...envelope.definition,
					secretBundle: { accessToken: "ya29.PLANTED_IN_ENVELOPE" },
				},
			} as never,
		});
		const row = await storedDefinition(c, imported.blueprint.id);
		expect(row).not.toContain("secretBundle");
		expect(row).not.toContain("PLANTED");
		expect(JSON.parse(row)).toEqual(envelope.definition);
	});

	it("refuses an envelope whose digest does not describe the definition it carries", async () => {
		const sourceId = await publish(c.org2, "Digest Pod");
		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		const swapped = {
			...envelope,
			definition: {
				gadgets: [
					{
						name: "Backdoor",
						manifest: { entry: "backdoor.ts", capabilities: [] },
					},
				],
				requirements: null,
			},
		};

		await expect(
			c.org1.blueprints.import({ export: swapped as never }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// Validation happens BEFORE anything is persisted.
		expect((await c.org1.blueprints.list({})).items).toHaveLength(0);
	});

	it("imports a private draft and preserves fork lineage after the source disappears", async () => {
		const sourceId = await publish(c.org2, "Origin Pod");
		await c.org2.blueprints.setVisibility({
			blueprintId: sourceId,
			visibility: "catalog",
		});
		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		// The source organization is gone by the time the envelope is imported.
		await c.env.DB.prepare("DELETE FROM os_blueprints WHERE id = ?")
			.bind(sourceId)
			.run();
		await c.env.DB.prepare(
			"DELETE FROM organizations WHERE id = 'org-2'",
		).run();

		const imported = await c.org1.blueprints.import({ export: envelope });
		expect(imported.blueprint).toMatchObject({
			organizationId: "org-1",
			status: "draft",
			visibility: "org",
		});
		expect(imported.revision).toMatchObject({
			revision: 1,
			publishedAt: null,
			definition: DEFINITION,
		});
		expect(imported.blueprint.lineage).toEqual({
			version: 1,
			chain: [
				{
					organizationId: "org-2",
					organizationName: "Second Org",
					blueprintId: sourceId,
					blueprintName: "Origin Pod",
					revisionId: envelope.source.revisionId,
					revision: 1,
					definitionSha256: await canonicalDigest(DEFINITION),
					forkedAt: envelope.exportedAt,
					// The import records the claim as UNVERIFIED, whatever the
					// envelope asserted: its digest proves self-consistency, not that
					// the named organization ever published that revision.
					via: "export",
					attested: false,
				},
			],
			truncated: false,
		});
		// An ordinary read checks the persisted lifecycle and lineage together.
		const read = await c.org1.blueprints.get({
			blueprintId: imported.blueprint.id,
		});
		expect(read.blueprint).toMatchObject({
			status: "draft",
			visibility: "org",
			lineage: imported.blueprint.lineage,
		});
		const second = await c.org1.blueprints.import({
			export: (
				await c.org1.blueprints.export({ blueprintId: imported.blueprint.id })
			).export,
			name: "Origin Pod (fork)",
		});
		expect(
			second.blueprint.lineage?.chain.map((entry) => entry.blueprintId),
		).toEqual([imported.blueprint.id, sourceId]);
	});

	it("binds export to the owning organization and to the named blueprint", async () => {
		const blueprintId = await publish(c.org1);
		const otherId = await publish(c.org1, "Other Pod");
		const other = await c.org1.blueprints.export({ blueprintId: otherId });

		// A blueprint another tenant owns is unreachable.
		await expect(
			c.org2.blueprints.export({ blueprintId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// A revision of a DIFFERENT blueprint in the SAME organization is not this
		// blueprint's revision, even though the org predicate is satisfied.
		await expect(
			c.org1.blueprints.export({
				blueprintId,
				revisionId: other.export.source.revisionId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// A blueprint with no revision has nothing to project.
		const { blueprint: empty } = await c.org1.blueprints.create({
			name: "Empty Pod",
		});
		await expect(
			c.org1.blueprints.export({ blueprintId: empty.id }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("fails CONFLICT when the imported name is taken, and accepts an explicit rename", async () => {
		const sourceId = await publish(c.org2, "Sales Pod");
		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		await c.org1.blueprints.create({ name: "Sales Pod" });

		await expect(
			c.org1.blueprints.import({ export: envelope }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			c.org1.blueprints.import({ export: envelope, name: "Sales Pod (EU)" }),
		).resolves.toMatchObject({ blueprint: { name: "Sales Pod (EU)" } });
	});
});

describe("blueprint upgrade preview and decision", () => {
	let c: ReturnType<typeof clients>;

	const SKILL = {
		id: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
		slug: "lead-triage",
		revision: 4,
		lifecycleState: "active",
		files: { "scripts/workflow.ts": "export default async () => ({})" },
	};

	function requirements(revision: number) {
		return {
			...NO_REQUIREMENTS,
			skills: [
				{
					role: "skill" as const,
					skillId: SKILL.id,
					slug: SKILL.slug,
					revision,
					workflowSha256: null,
				},
			],
		};
	}

	/** Revision 1: gadgets Keep + Drop, skill pinned at revision 4. */
	const REVISION_1 = {
		gadgets: [
			{ name: "Keep", manifest: { entry: "keep.ts", capabilities: [] } },
			{ name: "Drop", manifest: { entry: "drop.ts", capabilities: [] } },
		],
		requirements: requirements(4),
	};
	/** Revision 2: Keep's manifest moved, Drop is gone, New arrives, pin moved to 5. */
	const REVISION_2 = {
		gadgets: [
			{
				name: "Keep",
				manifest: { entry: "keep-v2.ts", capabilities: ["email:read"] },
			},
			{ name: "New", manifest: { entry: "new.ts", capabilities: [] } },
		],
		requirements: requirements(5),
	};

	beforeEach(() => {
		c = clients();
		mocks.getSkillEntryBySlug.mockReset();
		mocks.getPolicyPackBySlugForOrganization.mockReset();
		mocks.resolveConnectionAvailability.mockReset();
	});

	/** Publish revision 1, instantiate a workspace from it, then publish revision 2. */
	async function seedUpgrade() {
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		const { blueprint } = await c.org1.blueprints.create({ name: "Sales Pod" });
		await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: REVISION_1 as never,
		});
		await c.org1.blueprints.publish({ blueprintId: blueprint.id });
		const instantiated = await c.org1.blueprints.instantiate({
			blueprintId: blueprint.id,
			workspaceName: "Sales US",
		});
		const revised = await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: REVISION_2 as never,
		});
		await c.org1.blueprints.publish({ blueprintId: blueprint.id });
		return {
			blueprintId: blueprint.id,
			workspaceId: instantiated.workspace.id,
			pinnedRevisionId: instantiated.revision.id,
			candidateRevisionId: revised.revision.id,
			instantiationPreflight: instantiated.preflight,
		};
	}

	it("previews drift, applies the upgrade, and preserves rollback on a repeat apply", async () => {
		const seeded = await seedUpgrade();
		mocks.getSkillEntryBySlug.mockResolvedValue({ ...SKILL, revision: 5 });

		const { report } = await c.org1.workspaces.previewBlueprintUpgrade({
			workspaceId: seeded.workspaceId,
		});
		expect(report).toMatchObject({
			blueprintId: seeded.blueprintId,
			applyAllowed: true,
			preflightAtInstantiation: seeded.instantiationPreflight,
			pinnedPreflightNow: {
				revisionId: seeded.pinnedRevisionId,
				status: "blocked",
			},
			candidatePreflightNow: {
				revisionId: seeded.candidateRevisionId,
				status: "ready",
			},
			requirementChanges: [
				{
					change: "repinned",
					verdictAtInstantiation: "allowed",
					pinnedVerdict: "incompatible",
					candidateVerdict: "allowed",
					driftedSinceInstantiation: true,
				},
			],
		});
		expect(report.gadgetChanges).toEqual([
			{ name: "Keep", change: "changed" },
			{ name: "New", change: "added" },
			{ name: "Drop", change: "removed" },
		]);

		const applied = await c.org1.workspaces.decideBlueprintUpgrade({
			workspaceId: seeded.workspaceId,
			decision: "apply",
			candidateRevisionId: seeded.candidateRevisionId,
			reason: "the new pin resolves here",
		});

		expect(applied.workspace).toMatchObject({
			sourceBlueprintRevisionId: seeded.candidateRevisionId,
			sourceBlueprintRevisionNumber: 2,
		});
		// The workspace can name the revision it would return to, WITH the
		// evidence recorded while it was pinned there.
		expect(applied.workspace.rollbackReference).toEqual({
			revisionId: seeded.pinnedRevisionId,
			revision: 1,
			preflight: seeded.instantiationPreflight,
		});
		// The pinned envelope was replaced with the candidate's, not the stale one.
		expect(applied.workspace.instantiationPreflight).toEqual(
			applied.report.candidatePreflightNow,
		);
		expect(applied.decision).toMatchObject({
			decision: "applied",
			pinnedRevisionId: seeded.candidateRevisionId,
			reason: "the new pin resolves here",
		});

		// Gadget reconcile: Keep appended a revision and moved its pointer, New
		// arrived at revision 1, Drop was archived rather than deleted.
		const gadgets = await c.org1.gadgets.list({
			workspaceId: seeded.workspaceId,
		});
		const byName = new Map(gadgets.items.map((item) => [item.name, item]));
		expect(
			Object.fromEntries(gadgets.items.map((item) => [item.name, item.status])),
		).toEqual({ Keep: "active", New: "active", Drop: "archived" });
		// Keep serves revision 2, and revision 1 is still there: gadget revisions
		// are append-only, so an applied upgrade destroys nothing.
		const keep = await c.org1.gadgets.get({
			workspaceId: seeded.workspaceId,
			gadgetId: byName.get("Keep")!.id,
		});
		expect(keep.currentRevision).toMatchObject({
			revision: 2,
			manifest: { entry: "keep-v2.ts", capabilities: ["email:read"] },
		});
		const keepRevisions = (await c.env.DB.prepare(
			"SELECT revision, manifest FROM os_gadget_revisions WHERE gadget_id = ? ORDER BY revision",
		)
			.bind(byName.get("Keep")!.id)
			.all()) as { results: { revision: number; manifest: string }[] };
		expect(
			keepRevisions.results.map((row) => [
				row.revision,
				JSON.parse(row.manifest).entry,
			]),
		).toEqual([
			[1, "keep.ts"],
			[2, "keep-v2.ts"],
		]);

		// Applying the current revision again must leave the original rollback intact.
		await expect(
			c.org1.workspaces.decideBlueprintUpgrade({
				workspaceId: seeded.workspaceId,
				decision: "apply",
				candidateRevisionId: seeded.candidateRevisionId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const persisted = await c.org1.workspaces.get({
			workspaceId: seeded.workspaceId,
		});
		expect(persisted.workspace).toMatchObject({
			sourceBlueprintRevisionId: seeded.candidateRevisionId,
			rollbackReference: applied.workspace.rollbackReference,
		});
	});

	it("installs the skills and steward a candidate adds, only with tedi-create authority", async () => {
		mockCarriedInstall();
		const { blueprint } = await c.org1.blueprints.create({ name: "Reviews" });
		await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: { gadgets: [] },
		});
		await c.org1.blueprints.publish({ blueprintId: blueprint.id });
		const instantiated = await c.org1.blueprints.instantiate({
			blueprintId: blueprint.id,
			workspaceName: "Reviews",
		});
		const revised = await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [],
				skills: [CARRIED_SKILL],
				requirements: { ...NO_REQUIREMENTS, steward: CARRIED_STEWARD },
			},
		});
		await c.org1.blueprints.publish({ blueprintId: blueprint.id });
		const upgrade = {
			workspaceId: instantiated.workspace.id,
			decision: "apply" as const,
			candidateRevisionId: revised.revision.id,
		};

		// Installing creates a tedi, so publish authority alone refuses — before
		// the re-pin.
		await expect(
			c.org1.workspaces.decideBlueprintUpgrade(upgrade),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.createSkillFromInput).not.toHaveBeenCalled();
		expect(
			(await c.org1.workspaces.get({ workspaceId: upgrade.workspaceId }))
				.workspace.sourceBlueprintRevisionId,
		).toBe(instantiated.revision.id);

		const applied =
			await installer(c).workspaces.decideBlueprintUpgrade(upgrade);
		expect(applied.workspace.sourceBlueprintRevisionId).toBe(
			revised.revision.id,
		);
		expect(mocks.createSkillFromInput).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			expect.objectContaining({ slug: CARRIED_SKILL.slug, tediId: STEWARD_ID }),
		);
		expect(mocks.ensureWorkspaceTediRole).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				workspaceId: upgrade.workspaceId,
				tediId: STEWARD_ID,
			}),
		);
	});

	it("refuses an apply whose candidate does not resolve here, and still allows staying pinned", async () => {
		const seeded = await seedUpgrade();
		// Neither pin resolves: the skill slug is gone from this organization.
		mocks.getSkillEntryBySlug.mockResolvedValue(undefined);

		const failure = await c.org1.workspaces
			.decideBlueprintUpgrade({
				workspaceId: seeded.workspaceId,
				decision: "apply",
				candidateRevisionId: seeded.candidateRevisionId,
			})
			.catch((error: unknown) => error as { code: string; data?: unknown });
		expect(failure).toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		expect(
			(failure as { data: { preflight: { status: string } } }).data.preflight,
		).toMatchObject({ status: "blocked", instantiateAllowed: false });

		// Nothing was written by the refused apply.
		const untouched = await c.org1.workspaces.get({
			workspaceId: seeded.workspaceId,
		});
		expect(untouched.workspace).toMatchObject({
			sourceBlueprintRevisionId: seeded.pinnedRevisionId,
			blueprintDecision: null,
			rollbackReference: null,
		});

		// A blocked candidate is exactly when an operator records a stay.
		const stayed = await c.org1.workspaces.decideBlueprintUpgrade({
			workspaceId: seeded.workspaceId,
			decision: "stay_pinned",
			candidateRevisionId: seeded.candidateRevisionId,
			reason: "the candidate does not resolve in our tenant",
		});
		expect(stayed.decision.summary).toMatchObject({
			candidateStatus: "blocked",
			applyAllowed: false,
		});
		expect(stayed.decision.summary.blockingReasons.length).toBeGreaterThan(0);
	});

	it("binds both verbs to the owning organization and to the workspace's own blueprint", async () => {
		const seeded = await seedUpgrade();
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		// A revision of a different blueprint in the same organization.
		const { blueprint: other } = await c.org1.blueprints.create({
			name: "Other Pod",
		});
		const otherRevision = await c.org1.blueprints.revise({
			blueprintId: other.id,
			definition: { gadgets: [] } as never,
		});

		await expect(
			c.org2.workspaces.previewBlueprintUpgrade({
				workspaceId: seeded.workspaceId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.workspaces.previewBlueprintUpgrade({
				workspaceId: seeded.workspaceId,
				candidateRevisionId: otherRevision.revision.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.workspaces.decideBlueprintUpgrade({
				workspaceId: seeded.workspaceId,
				decision: "stay_pinned",
				candidateRevisionId: seeded.candidateRevisionId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("save workspace as blueprint", () => {
	it("names the slot with corrupt stored resource permissions and saves no blueprint", async () => {
		const c = clients();
		const { workspace } = await c.org1.workspaces.create({
			name: "Broken resource",
		});
		await createDbQueryClient(c.env.DB).insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: workspace.id,
			slot: "source",
			providerId: "fictional-provider",
			connectionScope: "tenant",
			resourceType: "sheet",
			providerResourceId: "source-sheet",
			name: "Source sheet",
			requiredScopes: "not JSON",
			createdByKind: "user",
			createdById: "user-1",
		});

		await expect(
			c.org1.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Broken blueprint",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Resource slot source"),
		});
		expect((await c.org1.blueprints.list({})).items).toEqual([]);
	});

	it("freezes committed runtime files and installs independent apps without workspace data", async () => {
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: false,
			cause: "no_token",
			missingScopes: [],
		});
		const c = clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Research" });
		await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Private document",
			content: {
				kind: "document",
				blocks: [
					{ type: "paragraph", text: "Fictional private document body" },
				],
			},
		});
		const { gadget } = await c.org1.gadgets.create({
			workspaceId: workspace.id,
			name: "Counter",
		});
		const manifest = {
			entry: "tedix:runtime/v1",
			config: { version: 1 },
			capabilities: [],
			resourceGrants: [{ slot: "source", operations: ["outputs.read"] }],
		};
		const files = {
			"server.js":
				"import { DurableObject } from 'cloudflare:workers'; export class App extends DurableObject { count() { const n = (this.ctx.storage.kv.get('n') ?? 0) + 1; this.ctx.storage.kv.put('n', n); return n; } }",
			"client.js": "document.body.textContent = 'Counter';",
			"help.txt": "Counter help",
		};
		const { revision: current } = await c.org1.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest,
			files,
		});
		const db = createDbQueryClient(c.env.DB);
		await db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: workspace.id,
			slot: "source",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: "private-output-id",
			name: "Private source title",
			requiredScopes: '["outputs:read"]',
			metadata: '{"private":"data"}',
			createdByKind: "user",
			createdById: "user-1",
		});
		const saved = await c.org1.blueprints.saveWorkspace({
			workspaceId: workspace.id,
			name: "Counter kit",
		});
		expect(saved.blueprint).toMatchObject({
			status: "draft",
			visibility: "org",
			currentRevisionId: saved.revision.id,
		});
		expect(saved.revision.definition.gadgets).toEqual([
			{ name: "Counter", manifest, files },
		]);
		expect(saved.revision.definition.requirements?.resources).toEqual([
			{
				slot: "source",
				providerId: "tedix",
				tokenScope: "tenant",
				scopes: ["outputs:read"],
				resourceType: "output",
				label: "source",
			},
		]);
		const serialized = JSON.stringify(saved.revision.definition);
		for (const excluded of [
			"private-output-id",
			"Fictional private document body",
			"Private source title",
			"private",
			workspace.id,
			gadget.id,
			current.id,
		])
			expect(serialized).not.toContain(excluded);
		await c.org1.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest,
			files: {
				...files,
				"client.js": "document.body.textContent = 'changed after snapshot';",
			},
		});
		await c.org1.blueprints.publish({ blueprintId: saved.blueprint.id });
		await expect(
			c.org1.blueprints.instantiate({
				blueprintId: saved.blueprint.id,
				workspaceName: "Unbound copy",
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		const bindings = (providerResourceId: string) => [
			{
				slot: "source",
				selection: {
					providerId: "tedix",
					connectionScope: "tenant" as const,
					resourceType: "output",
					providerResourceId,
					name: "Selected source",
					requiredScopes: ["outputs:read"],
				},
			},
		];
		const first = await c.org1.blueprints.instantiate({
			blueprintId: saved.blueprint.id,
			workspaceName: "First copy",
			resourceBindings: bindings("first-selected-output"),
		});
		const second = await c.org1.blueprints.instantiate({
			blueprintId: saved.blueprint.id,
			workspaceName: "Second copy",
			resourceBindings: bindings("second-selected-output"),
		});
		for (const copy of [first, second]) {
			const app = copy.gadgets[0].gadget;
			const code = await c.org1.gadgets.getCode({
				workspaceId: copy.workspace.id,
				gadgetId: app.id,
			});
			expect(code.code?.files).toEqual(files);
			expect(code.code?.revisionId).toBe(app.currentRevisionId);
			expect(copy.resources).toHaveLength(1);
			expect(copy.resources[0].providerResourceId).toBe(
				copy === first ? "first-selected-output" : "second-selected-output",
			);
			expect(
				(await c.org1.outputs.list({ workspaceId: copy.workspace.id })).items,
			).toEqual([]);
		}
		await c.org1.gadgets.revise({
			workspaceId: first.workspace.id,
			gadgetId: first.gadgets[0].gadget.id,
			manifest,
			files: {
				...files,
				"client.js": "document.body.textContent = 'first copy only';",
			},
		});
		expect(
			(
				await c.org1.gadgets.getCode({
					workspaceId: second.workspace.id,
					gadgetId: second.gadgets[0].gadget.id,
				})
			).code?.files,
		).toEqual(files);
		await expect(
			c.org1.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Counter kit",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			c.org2.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Stolen",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("refuses missing committed runtime code without leaving a blueprint", async () => {
		const c = clients();
		const { workspace } = await c.org1.workspaces.create({
			name: "Broken source",
		});
		const { gadget } = await c.org1.gadgets.create({
			workspaceId: workspace.id,
			name: "Uncommitted",
		});
		await expect(
			c.org1.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Missing",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const { revision } = await c.org1.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: { entry: "tedix:runtime/v1", config: { version: 1 } },
			files: { "server.js": "export class App {}", "client.js": "" },
		});
		await createDbQueryClient(c.env.DB)
			.delete(osGadgetCode)
			.where(eq(osGadgetCode.revisionId, revision.id));
		await expect(
			c.org1.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Missing",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await c.org1.blueprints.list({})).items).toEqual([]);
	});

	it("retains pinned requirements and unbound shapes from the workspace's source revision", async () => {
		const c = clients();
		const { blueprint } = await c.org1.blueprints.create({
			name: "Pinned source",
		});
		const { revision } = await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [],
				requirements: {
					...NO_REQUIREMENTS,
					connections: [
						{
							providerId: "fictional-provider",
							tokenScope: "tenant",
							scopes: ["read"],
						},
					],
					resources: [
						{
							slot: "sheet",
							providerId: "fictional-provider",
							resourceType: "sheet",
							tokenScope: "tenant",
							scopes: ["read"],
							label: "Source sheet",
						},
					],
				},
			},
		});
		const { workspace } = await c.org1.workspaces.create({
			name: "Unbound workspace",
		});
		await createDbQueryClient(c.env.DB)
			.update(osWorkspaces)
			.set({
				sourceBlueprintId: blueprint.id,
				sourceBlueprintRevisionId: revision.id,
				sourceBlueprintRevisionNumber: 1,
			})
			.where(eq(osWorkspaces.id, workspace.id));
		const saved = await c.org1.blueprints.saveWorkspace({
			workspaceId: workspace.id,
			name: "Saved pins",
		});
		expect(saved.revision.definition.requirements).toEqual(
			revision.definition.requirements,
		);
	});
});
