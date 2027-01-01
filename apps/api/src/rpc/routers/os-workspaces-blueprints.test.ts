import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import { workItemsContractRouter } from "./work-items";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import {
	osBlueprintRevisions,
	osBlueprints,
	osGadgetCode,
} from "@tedix/db/schema-pg/tables/os-apps";
import { projects } from "@tedix/db/schema-pg/tables/work";
import { skillEntries } from "@tedix/db/schema-pg/tables/skills";
import {
	osShareLinks,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import * as calendarAccounts from "../../services/calendar-coordinator/credentials";
import * as namedVault from "./connections/connection-candidates";
/**
 * Blueprint routes end to end against Postgres: tenant binding, the
 * publish and catalog gates, dependency preflight, export/import, upgrades and
 * saving a workspace as a blueprint.
 */
import { withCoreStore } from "@tedix/db/core-store/scope";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { OsGadgetManifestWriteSchema } from "@tedix/api-contract/schemas/os-gadgets";
import customerUpdatesClient from "../../../../os/src/runtime-apps/customer-updates/client.js?raw";
import customerUpdatesManifest from "../../../../os/src/runtime-apps/customer-updates/manifest.json";
import customerUpdatesServer from "../../../../os/src/runtime-apps/customer-updates/server.js?raw";
import replyCollectionClient from "../../../../os/src/runtime-apps/reply-collection/client.js?raw";
import replyCollectionManifest from "../../../../os/src/runtime-apps/reply-collection/manifest.json";
import replyCollectionServer from "../../../../os/src/runtime-apps/reply-collection/server.js?raw";
import {
	workspaceClient,
	apiKeyContext,
	clients,
	userContext,
} from "./__tests__/os-workspaces-clients";

// Lookups outside the blueprint store are mocked per test; the core database stays real.
const mocks = vi.hoisted(() => ({
	getPolicyPackBySlugForOrganization: vi.fn(),
	getRuntimeProfileById: vi.fn(),
	getSkillEntryBySlug: vi.fn(),
	resolveConnectionAvailability: vi.fn(),
	getTediById: vi.fn(),
	getTediBySlug: vi.fn(),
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

vi.mock("../../services/connection-availability", () => ({
	resolveConnectionAvailability: mocks.resolveConnectionAvailability,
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
	getTediBySlug: mocks.getTediBySlug,
	getTediByIdForOrganization: mocks.getTediByIdForOrganization,
}));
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

type BlueprintClient = Awaited<
	ReturnType<typeof clients>
>["org1"]["blueprints"];
type BlueprintDefinition = Parameters<
	BlueprintClient["revise"]
>[0]["definition"];
type BlueprintRequirements = NonNullable<BlueprintDefinition["requirements"]>;

async function publishBlueprint(
	client: BlueprintClient,
	name: string,
	definition: BlueprintDefinition,
	visibility: "org" | "catalog" = "org",
) {
	const { blueprint } = await client.create({ name });
	await client.revise({ blueprintId: blueprint.id, definition });
	const published = await client.publish({ blueprintId: blueprint.id });
	if (visibility === "catalog")
		await client.setVisibility({ blueprintId: blueprint.id, visibility });
	return published;
}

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
	c: Awaited<ReturnType<typeof clients>>,
	blueprintId: string,
): Promise<string> {
	const row = (
		await c.env.engine.query(
			"SELECT definition FROM os_blueprint_revisions WHERE blueprint_id = $1",
			[blueprintId],
		)
	).rows[0] as { definition: string };
	return row.definition;
}

/** An org-1 member who may also create and update tedis. */
function installer(
	c: Awaited<ReturnType<typeof clients>>,
	permissions = [
		"os:read",
		"os:author",
		"os:run",
		"os:publish",
		"os:admin",
		"tedis:create",
		"tedis:update",
	],
) {
	return workspaceClient({
		context: userContext({ env: c.env, organizationId: "org-1", permissions }),
	});
}

describe("blueprints", () => {
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
	});

	it("binds sample and copied sheets from the gallery without leaving a workspace on refusal", async () => {
		const { blueprint } = await publishBlueprint(
			c.org2.blueprints,
			"Sheet dashboard",
			{
				gadgets: [
					{
						name: "Dashboard",
						manifest: {
							entry: "dashboard.ts",
							capabilities: [],
							config: {
								settings: {
									columns: { date: "Date", count: "Count" },
									slotColumns: {
										activity_sheet: ["Date", "Title", "Upvotes"],
										snapshots_sheet: ["Date", "Total score", "Contributions"],
									},
									sampleRowsBySlot: { snapshots_sheet: 12 },
								},
							},
							resourceGrants: ["activity_sheet", "snapshots_sheet"].map(
								(slot) => ({
									slot,
									operations: ["outputs.read"],
								}),
							),
						},
					},
				],
				requirements: {
					...NO_REQUIREMENTS,
					resources: [
						{ slot: "activity_sheet", label: "Activity sheet" },
						{ slot: "snapshots_sheet", label: "Daily totals sheet" },
					].map((resource) => ({
						...resource,
						providerId: "tedix",
						resourceType: "output",
						tokenScope: "tenant" as const,
						scopes: [],
					})),
				},
			},
			"catalog",
		);
		expect(
			(await c.org1.blueprints.galleryPage({ blueprintId: blueprint.id }))
				.blueprint.sheetInputs,
		).toEqual([
			{
				slot: "activity_sheet",
				label: "Activity sheet",
				sampleAvailable: true,
			},
			{
				slot: "snapshots_sheet",
				label: "Daily totals sheet",
				sampleAvailable: true,
			},
		]);
		const sourceWorkspace = await c.org1.workspaces.create({ name: "Source" });
		const foreignWorkspace = await c.org2.workspaces.create({
			name: "Foreign",
		});
		const content = {
			kind: "sheet" as const,
			columns: ["Date", "Count"],
			rows: [["2026-10-01", 5]],
		};
		const source = await c.org1.outputs.create({
			workspaceId: sourceWorkspace.workspace.id,
			kind: "sheet",
			title: "October",
			content,
		});
		const foreign = await c.org2.outputs.create({
			workspaceId: foreignWorkspace.workspace.id,
			kind: "sheet",
			title: "Other",
			content,
		});
		const install = (source: string, workspaceName = "Dashboard workspace") =>
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: blueprint.id,
				workspaceName,
				sheetInputs: [
					{ slot: "activity_sheet", source: "sample" },
					{ slot: "snapshots_sheet", source },
				],
			});
		await expect(
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: blueprint.id,
				workspaceName: "Missing sheets",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Activity sheet"),
		});
		await expect(install(foreign.output.id)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Daily totals sheet"),
		});
		await expect(install(source.output.id, "Source")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			(await c.org1.workspaces.list({})).items.map(({ name }) => name),
		).toEqual(["Source"]);
		expect(
			(await c.org1.blueprints.list({})).items.map(({ name }) => name),
		).not.toContain("Sheet dashboard");

		const made = await install(source.output.id);
		const activity = made.resources.find(
			({ slot }) => slot === "activity_sheet",
		)!;
		const snapshots = made.resources.find(
			({ slot }) => slot === "snapshots_sheet",
		)!;
		const sample = await c.org1.outputs.get({
			outputId: activity.providerResourceId,
		});
		const copy = await c.org1.outputs.get({
			outputId: snapshots.providerResourceId,
		});
		expect(sample.output).toMatchObject({
			workspaceId: made.workspace.id,
			title: "Activity sheet (sample)",
		});
		expect(sample.currentRevision.content).toMatchObject({
			kind: "sheet",
			columns: ["Date", "Title", "Upvotes"],
			rows: expect.arrayContaining([expect.any(Array)]),
		});
		expect(copy.output).toMatchObject({
			workspaceId: made.workspace.id,
			title: "October",
		});
		expect(copy.output.id).not.toBe(source.output.id);
		expect(copy.currentRevision.content).toMatchObject(content);
		expect(made.revision.definition.requirements?.outputs).toEqual([]);

		const samples = await c.org1.blueprints.instantiateFromGallery({
			blueprintId: blueprint.id,
			workspaceName: "Both sample sheets",
			sheetInputs: [
				{ slot: "activity_sheet", source: "sample" },
				{ slot: "snapshots_sheet", source: "sample" },
			],
		});
		const activitySample = await c.org1.outputs.get({
			outputId: samples.resources.find(({ slot }) => slot === "activity_sheet")!
				.providerResourceId,
		});
		const dailyTotalsSample = await c.org1.outputs.get({
			outputId: samples.resources.find(
				({ slot }) => slot === "snapshots_sheet",
			)!.providerResourceId,
		});
		expect(activitySample.output.title).toBe("Activity sheet (sample)");
		expect(activitySample.currentRevision.content).toMatchObject({
			kind: "sheet",
			columns: ["Date", "Title", "Upvotes"],
		});
		expect(dailyTotalsSample.output.title).toBe("Daily totals sheet (sample)");
		expect(dailyTotalsSample.currentRevision.content).toMatchObject({
			kind: "sheet",
			columns: ["Date", "Total score", "Contributions"],
			rows: expect.arrayContaining([expect.any(Array)]),
		});
		expect(
			(dailyTotalsSample.currentRevision.content as { rows: unknown[] }).rows,
		).toHaveLength(12);
	});

	it("creates declared outputs and tenant-bound slots when installing from the gallery", async () => {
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
		const { blueprint } = await publishBlueprint(
			c.org2.blueprints,
			"Output kit",
			{
				gadgets: [
					{
						name: "Editor",
						manifest: {
							entry: "editor.ts",
							capabilities: [],
							resourceGrants: [{ slot: "notes", operations: ["outputs.read"] }],
						},
					},
				],
				requirements: { ...NO_REQUIREMENTS, outputs },
			},
			"catalog",
		);
		const result = await c.org1.blueprints.instantiateFromGallery({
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
	});

	it("drafts, revises with CAS, and publishes the current revision", async () => {
		const { blueprint } = await c.org1.blueprints.create({
			name: "Sales Pod",
		});

		await expect(
			c.org1.blueprints.publish({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				gadgets: [{ name: "CRM", manifest: { entry: "crm.ts" } }],
			},
			expectedRevision: 0,
		});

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
		await expect(
			c.org2.blueprints.revisions({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await c.org1.blueprints.publish({
			blueprintId: blueprint.id,
		});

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
		await c.env.db
			.update(organizationMembers)
			.set({ role: "owner", userId: "human-1", kind: "human" })
			.where(eq(organizationMembers.id, "member-1"));
		await c.env.db.run(sql.raw(signInIdentities({ "human-1": "user-1" })));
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
		await c.org1.blueprints.delete({ blueprintId: blueprint.id });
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
		});
		expect(instantiated.workspace).toMatchObject({
			name: "Sales EU",
			sourceBlueprintId: blueprint.id,
			sourceBlueprintRevisionId: published.revision.id,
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
	let c: Awaited<ReturnType<typeof clients>>;

	// The `skill_entries` fields preflight reads.
	const SKILL = {
		id: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
		slug: "lead-triage",
		revision: 4,
		lifecycleState: "active",
		files: { "scripts/workflow.ts": "export default async () => ({})" },
	};

	function requirements(overrides: Partial<BlueprintRequirements> = {}) {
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
		requirements: BlueprintDefinition["requirements"],
		name = "Sales Pod",
	): Promise<string> {
		const { blueprint } = await publishBlueprint(c.org1.blueprints, name, {
			gadgets: [{ name: "CRM", manifest: { entry: "crm.ts" } }],
			requirements,
		});
		return blueprint.id;
	}

	beforeEach(async () => {
		c = await clients();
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

	it("allows instantiation when a connection still needs consent", async () => {
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: false,
			cause: "no_token",
			reason: "no active tenant connection satisfies the requested scopes",
		});
		const blueprintId = await publishPinned(
			requirements({
				skills: [],
				connections: [
					{ providerId: "gmail", tokenScope: "tenant", scopes: ["gmail.send"] },
				],
			}),
		);

		const { preflight } = await c.org1.blueprints.instantiate({
			blueprintId,
			workspaceName: "Sales EU",
		});
		expect(preflight).toMatchObject({
			status: "needs_consent",
			decisions: [{ subject: "gmail", verdict: "consent_required" }],
		});

		// A platform gap no consent repairs stays `missing`, still non-blocking.
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: false,
			cause: "provider_unregistered",
			reason: "connection provider gmail is not registered with Descope",
		});
		const unregistered = await c.org1.blueprints.preflight({ blueprintId });
		expect(unregistered.preflight).toMatchObject({
			instantiateAllowed: true,
			decisions: [{ verdict: "missing" }],
		});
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
		const listed = await c.org1.resources.list({
			workspaceId: result.workspace.id,
		});
		expect(listed.items[0]).toMatchObject({
			personalOwnerUserId: "user-1",
			connectionInstanceId: instanceId,
			providerAccess: { canRead: true, canWrite: true },
			requiredScopes: [root],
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
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
	});

	async function publishGalleryBlueprint(
		name = "Sales Pod",
		visibility: "org" | "catalog" = "catalog",
	): Promise<string> {
		const { blueprint } = await publishBlueprint(
			c.org2.blueprints,
			name,
			{
				gadgets: [
					{
						name: "CRM",
						manifest: { entry: "crm.ts", capabilities: ["email:read"] },
					},
				],
			},
			visibility,
		);
		return blueprint.id;
	}

	it("gates visibility on publish and binds the write to the owning tenant", async () => {
		const { blueprint } = await c.org1.blueprints.create({ name: "Draft Pod" });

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
	});

	it("serves a typed sheet slot of a catalog app starter across organizations", async () => {
		const sheetApp = {
			name: "Dashboard",
			manifest: {
				entry: "tedix:runtime/v1",
				description: "Compare weekly totals",
				capabilities: [],
				resourceGrants: [{ slot: "rows", operations: ["outputs.read"] }],
			},
			files: {
				"client.js": "export {};",
				"server.js": "export default {};",
			},
		};
		const requirements = (extra: Partial<BlueprintRequirements> = {}) => ({
			...NO_REQUIREMENTS,
			resources: [
				{
					slot: "rows",
					providerId: "tedix",
					tokenScope: "tenant" as const,
					scopes: [],
					resourceType: "output",
					label: "Rows sheet",
				},
			],
			...extra,
		});
		const definition = {
			gadgets: [sheetApp],
			requirements: requirements(),
		};
		const { blueprint } = await publishBlueprint(
			c.org2.blueprints,
			"Sheet Dashboard",
			definition,
		);
		await expect(
			c.org1.blueprints.galleryStarter({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect((await c.org1.blueprints.appStarters({})).items).toEqual([]);
		expect((await c.org2.blueprints.appStarters({})).items).toEqual([
			expect.objectContaining({ id: blueprint.id, from: "organization" }),
		]);
		await c.org2.blueprints.setVisibility({
			blueprintId: blueprint.id,
			visibility: "catalog",
		});
		const { starter } = await c.org1.blueprints.galleryStarter({
			blueprintId: blueprint.id,
		});
		expect(starter).toMatchObject({
			app: sheetApp,
			resources: [
				{ slot: "rows", label: "Rows sheet", resourceType: "output" },
			],
		});
		expect(JSON.stringify(starter)).not.toContain("org-2");

		// Not a one-app starter: two apps, a Work grant with no declared slot, a
		// pinned skill, a non-runtime editor.
		const workGrant = { slot: "area", operations: ["work.read"] };
		const workspaceTemplates: BlueprintDefinition[] = [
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
			const { blueprint } = await publishBlueprint(
				c.org2.blueprints,
				`Workspace ${index}`,
				definition,
				"catalog",
			);
			await expect(
				c.org1.blueprints.galleryStarter({ blueprintId: blueprint.id }),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		}
		expect((await c.org1.blueprints.appStarters({})).items).toEqual([
			{
				id: blueprint.id,
				from: "gallery",
				name: "Sheet Dashboard",
				appName: "Dashboard",
				description: "Compare weekly totals",
				templateDescription: null,
				sourceIds: [],
			},
		]);
		expect(
			(await c.org1.blueprints.appStarters({ after: blueprint.id })).items,
		).toEqual([]);
	});

	it("continues after an empty starter page to find eligible apps", async () => {
		const app = {
			name: "Example app",
			manifest: { entry: "example", capabilities: [] },
		};
		const candidates = Array.from({ length: 51 }, (_, index) => ({
			id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
			revisionId: crypto.randomUUID(),
			name: `Template ${index}`,
		}));
		const timestamp = new Date().toISOString();
		const actor = { createdByKind: "user" as const, createdById: "user-1" };
		await c.env.db.insert(osBlueprints).values(
			candidates.map(({ id, revisionId, name }) => ({
				...actor,
				id,
				name,
				organizationId: "org-1",
				status: "published" as const,
				currentRevisionId: revisionId,
				createdAt: timestamp,
				updatedAt: timestamp,
			})),
		);
		await c.env.db.insert(osBlueprintRevisions).values(
			candidates.map(({ id, revisionId }, index) => ({
				...actor,
				id: revisionId,
				blueprintId: id,
				organizationId: "org-1",
				revision: 1,
				definition: JSON.stringify({
					gadgets: [app],
					...(index < 50
						? { starterContent: { documents: [], tasks: ["Example task"] } }
						: {}),
				}),
				createdAt: timestamp,
				publishedAt: timestamp,
			})),
		);

		const first = await c.org1.blueprints.appStarters({});
		expect(first).toEqual({ items: [], next: candidates[49]!.id });
		const last = await c.org1.blueprints.appStarters({ after: first.next });
		expect(last.items).toEqual([
			expect.objectContaining({ id: candidates[50]!.id }),
		]);
		expect(last.next).toBeUndefined();
	});

	it("shares only this workspace's files, apps and folders with a named person from chat", async () => {
		const { workspaceChatAction } =
			await import("../../services/workspace-chat-action");
		await c.env.db.insert(organizationMembers).values({
			id: "member-kai",
			organizationId: "org-1",
			userId: "kai-user",
			email: "kai@example.test",
			name: "Kai Berg",
			role: "member",
			status: "active",
			kind: "human",
		});
		const make = async (name: string) => {
			const { workspace } = await c.org1.workspaces.create({
				name,
				visibility: "private",
			});
			const { output } = await c.org1.outputs.create({
				workspaceId: workspace.id,
				kind: "sheet",
				title: "Orders",
			});
			return { workspaceId: workspace.id, outputId: output.id };
		};
		const [{ workspaceId, outputId }, elsewhere] = [
			await make("Sales"),
			await make("Elsewhere"),
		];
		await c.org1.outputs.setFolder({ outputId, folderPath: "Shared" });
		const chat = (
			action: string,
			input: Record<string, unknown>,
			phase: "run" | "describe" = "run",
		) =>
			withCoreStore(c.env, () =>
				workspaceChatAction(c.env, {
					organizationId: "org-1",
					workspaceId,
					turnId: crypto.randomUUID(),
					userId: "user-1",
					phase,
					action,
					input,
				}),
			);
		const person = "Kai";
		expect(
			await chat(
				"sharing.addPerson",
				{ outputId, person: "Nobody Here" },
				"describe",
			),
		).toMatchObject({
			status: "refused",
			message: expect.stringContaining('"Nobody Here"'),
		});
		expect(
			await chat("sharing.addPerson", { outputId, person }, "describe"),
		).toEqual({ status: "ok", value: "Orders: share with Kai" });
		expect(await chat("sharing.people", { outputId })).toMatchObject({
			value: { people: [], links: [] },
		});
		expect(
			await chat("sharing.addPerson", {
				outputId: elsewhere.outputId,
				person,
			}),
		).toMatchObject({ status: "refused" });
		expect(
			await chat("sharing.addPerson", { outputId, person, level: "comment" }),
		).toMatchObject({
			status: "ok",
			value: { status: "added", email: "kai@example.test", level: "comment" },
		});
		expect(
			await chat("sharing.addPerson", { folderPath: "Shared", person }),
		).toMatchObject({ status: "ok", value: { status: "added" } });
		expect(await chat("sharing.people", { outputId })).toMatchObject({
			status: "ok",
			value: { people: [{ name: "Kai Berg", level: "comment" }] },
		});
		// The folder holding the file is still shared.
		expect(
			await chat("sharing.removePerson", { outputId, person }),
		).toMatchObject({
			status: "ok",
			value: {
				status: "removed",
				stillOpensThrough: ["folder"],
			},
		});
		expect(await chat("sharing.people", { outputId })).toMatchObject({
			value: { people: [] },
		});
		// A link for the whole organization says how often it was opened.
		await c.env.db
			.update(osShareLinks)
			.set({ access: "organization" })
			.where(eq(osShareLinks.resourceId, outputId));
		expect(await chat("sharing.people", { outputId })).toMatchObject({
			status: "ok",
			value: {
				links: [
					{
						access: "organization",
						opens: { count: 0, lastOpenedAt: null, colleagues: [] },
					},
				],
			},
		});
	});

	it("adds a gallery app and switches its automatic run from chat with the sender's own access", async () => {
		const { workspaceChatAction } =
			await import("../../services/workspace-chat-action");
		const { workspace } = await c.org1.workspaces.create({ name: "Sales" });
		const { workspace: other } = await c.org1.workspaces.create({
			name: "Elsewhere",
		});
		const sheet = async (workspaceId: string, title: string) =>
			(await c.org1.outputs.create({ workspaceId, kind: "sheet", title }))
				.output.id;
		const [orders, foreign] = [
			await sheet(workspace.id, "Orders"),
			await sheet(other.id, "Private"),
		];
		const chat = (
			action: string,
			input: Record<string, unknown>,
			sender: { phase?: string; userId?: string } = {},
		) =>
			withCoreStore(c.env, () =>
				workspaceChatAction(c.env, {
					organizationId: "org-1",
					workspaceId: workspace.id,
					turnId: crypto.randomUUID(),
					userId: "user-1",
					phase: "run",
					action,
					input,
					...sender,
				}),
			);
		const {
			blueprint: { id: blueprintId },
		} = await publishBlueprint(c.org2.blueprints, "Order board", {
			gadgets: [
				{
					name: "Order board",
					manifest: {
						entry: "tedix:runtime/v1",
						capabilities: [],
						resourceGrants: [{ slot: "rows", operations: ["outputs.read"] }],
						config: {
							version: 1,
							settings: { sheetSlot: "rows" },
							triggers: [
								{
									id: "daily",
									kind: "schedule",
									cron: "0 7 * * *",
									method: "refresh",
								},
							],
						},
					},
					files: {
						"client.js": "export {};",
						"server.js":
							"export class App { constructor(ctx, env) {} refresh() { return 1; } }",
					},
				},
			],
			requirements: {
				...NO_REQUIREMENTS,
				resources: [
					{
						slot: "rows",
						providerId: "tedix",
						tokenScope: "tenant",
						scopes: [],
						resourceType: "output",
						label: "Orders sheet",
					},
				],
			},
		});
		const add = (sheets: Record<string, string>) =>
			chat("apps.addTemplate", { blueprintId, sheets });
		// Another organization's template stays invisible until it is listed.
		expect(await add({ rows: orders })).toMatchObject({ status: "refused" });
		await c.org2.blueprints.setVisibility({
			blueprintId,
			visibility: "catalog",
		});
		expect(
			await chat(
				"blueprints.installFromGallery",
				{
					blueprintId,
					workspaceName: "Unbound",
					resourceBindings: [],
				},
				{ phase: "describe" },
			),
		).toMatchObject({
			status: "refused",
			message: expect.stringContaining("Orders sheet"),
		});
		// A sheet of another workspace never becomes readable through a template.
		expect(await add({ rows: foreign })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("in this workspace"),
		});
		expect(
			(await c.org1.gadgets.list({ workspaceId: workspace.id })).items.map(
				({ name }) => name,
			),
		).not.toContain("Order board");

		const added = await add({ rows: orders });
		if (added.status !== "ok") throw new Error(added.message);
		const app = added.value as { id: string; openSlots: unknown[] };
		expect(app.openSlots).toEqual([]);
		const { currentRevision } = await c.org1.gadgets.get({
			workspaceId: workspace.id,
			gadgetId: app.id,
		});
		const [grant] = currentRevision!.manifest.resourceGrants!;
		expect(currentRevision!.manifest.config?.settings).toEqual({
			sheetSlot: grant!.slot,
		});
		const { items: sources } = await c.org1.resources.list({
			workspaceId: workspace.id,
			slots: [grant!.slot],
		});
		expect(sources).toMatchObject([{ providerResourceId: orders }]);
		expect(await add({ rows: orders })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("already exists"),
		});

		const trigger = { appId: app.id, triggerId: "daily", enabled: true };
		expect(
			await chat("apps.setTrigger", trigger, { phase: "describe" }),
		).toEqual({ status: "ok", value: 'Order board: turn on "daily"' });
		const enabled = async () => {
			const read = await chat("apps.triggers", { appId: app.id });
			if (read.status !== "ok") throw new Error(read.message);
			return (read.value as Array<{ enabled: boolean }>).map(
				(row) => row.enabled,
			);
		};
		expect(await enabled()).toEqual([false]);
		// Someone who is not a member of the organization is no sender at all.
		await expect(
			chat("apps.setTrigger", trigger, { userId: "stranger" }),
		).rejects.toThrow("active person");
		await c.env.db
			.update(organizationMembers)
			.set({ role: "viewer" })
			.where(eq(organizationMembers.userId, "user-1"));
		expect(await chat("apps.setTrigger", trigger)).toMatchObject({
			status: "refused",
		});
		await c.env.db
			.update(organizationMembers)
			.set({ role: "member" })
			.where(eq(organizationMembers.userId, "user-1"));
		expect(await enabled()).toEqual([false]);
		expect(await chat("apps.setTrigger", trigger)).toEqual({
			status: "ok",
			value: { enabled: true },
		});
		expect(await enabled()).toEqual([true]);
	});

	it("adds Customer updates with a linked project and a dedicated blank document", async () => {
		c.env.OS_URL = "https://os.example.test";
		const projectId = crypto.randomUUID();
		await c.env.db.insert(projects).values({
			id: projectId,
			orgId: "org-1",
			name: "Sample launch",
			key: "sample-launch",
			createdAt: new Date().toISOString(),
		});
		const { workspace } = await c.org1.workspaces.create({
			name: "Sample launch",
		});
		const { resource } = await c.org1.resources.create({
			workspaceId: workspace.id,
			slot: "launch",
			selection: {
				providerId: "tedix",
				resourceType: "project",
				connectionScope: "tenant",
				providerResourceId: projectId,
				name: "Sample launch",
				requiredScopes: [],
				metadata: {},
			},
		});
		const { blueprint } = await publishBlueprint(
			c.org1.blueprints,
			"Customer updates",
			{
				gadgets: [
					{
						name: "Customer updates",
						manifest: OsGadgetManifestWriteSchema.parse(
							customerUpdatesManifest,
						),
						files: {
							"client.js": customerUpdatesClient,
							"server.js": customerUpdatesServer,
						},
					},
				],
				requirements: {
					version: 1,
					skills: [],
					connections: [],
					policies: [],
					runtime: null,
					layout: null,
					outputs: [],
					resources: [
						{
							slot: "milestone_project",
							label: "Project",
							providerId: "tedix",
							tokenScope: "tenant",
							resourceType: "project",
							scopes: [],
						},
					],
				},
			},
		);
		const { revision, openSlots } = await c.org1.gadgets.addTemplate({
			workspaceId: workspace.id,
			blueprintId: blueprint.id,
			from: "organization",
			areaResourceId: resource.id,
		});
		expect(openSlots).toEqual([]);
		expect(revision.manifest.config?.settings).toMatchObject({
			projectId,
			projectSlot: "launch",
		});
		expect(
			(await c.org1.outputs.list({ workspaceId: workspace.id })).items,
		).toMatchObject([{ kind: "document", title: "Customer updates" }]);
	});

	it("adds Collect replies from the shared gallery with a fresh, guest-hidden sheet", async () => {
		const { workspaceChatAction } =
			await import("../../services/workspace-chat-action");
		const { workspace } = await c.org1.workspaces.create({
			name: "Project replies",
		});
		const { output } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Existing answers",
		});
		const { items: files } = await c.org1.resources.list({
			workspaceId: workspace.id,
		});
		await c.org1.resources.rename({
			workspaceId: workspace.id,
			resourceId: files[0]!.id,
			slot: "replies",
			expectedUpdatedAt: files[0]!.updatedAt,
		});
		const { blueprint } = await publishBlueprint(
			c.org2.blueprints,
			"Collect replies",
			{
				gadgets: [
					{
						name: "Collect replies",
						manifest: OsGadgetManifestWriteSchema.parse(
							replyCollectionManifest,
						),
						files: {
							"client.js": replyCollectionClient,
							"server.js": replyCollectionServer,
						},
					},
				],
			},
		);
		const blueprintId = blueprint.id;
		await c.org2.blueprints.setVisibility({
			blueprintId,
			visibility: "catalog",
		});
		const add = (
			input: Omit<
				Parameters<typeof c.org1.gadgets.addTemplate>[0],
				"workspaceId" | "blueprintId"
			>,
		) =>
			c.org1.gadgets.addTemplate({
				workspaceId: workspace.id,
				blueprintId,
				...input,
			});
		await expect(add({ sheets: { replies: output.id } })).rejects.toMatchObject(
			{ code: "BAD_REQUEST" },
		);
		const { gadget, revision, openSlots } = await add({});
		expect(openSlots).toEqual([]);
		const slot = revision.manifest.resourceGrants![0]!.slot;
		expect(slot).not.toBe("replies");
		expect(revision.manifest).toMatchObject({
			config: { privateOutputSlots: [slot], settings: { replySlot: slot } },
		});
		const { items } = await c.org1.resources.list({
			workspaceId: workspace.id,
			slots: [slot],
		});
		expect(items).toHaveLength(1);
		expect(items[0]!.providerResourceId).not.toBe(output.id);
		const { currentRevision } = await c.org1.gadgets.get({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
		});
		expect(currentRevision?.id).toBe(revision.id);

		const { workspace: chatWorkspace } = await c.org1.workspaces.create({
			name: "Chat replies",
			visibility: "private",
		});
		for (const tediId of [undefined, "named-tedi"]) {
			expect(
				await withCoreStore(c.env, () =>
					workspaceChatAction(c.env, {
						organizationId: "org-1",
						workspaceId: chatWorkspace.id,
						turnId: crypto.randomUUID(),
						userId: "user-1",
						tediId,
						phase: "run",
						action: "apps.starters",
						input: {},
					}),
				),
			).toMatchObject({
				status: "ok",
				value: {
					items: expect.arrayContaining([
						expect.objectContaining({ id: blueprintId }),
					]),
				},
			});
		}
		const chat = (phase: "describe" | "run") =>
			withCoreStore(c.env, () =>
				workspaceChatAction(c.env, {
					organizationId: "org-1",
					workspaceId: chatWorkspace.id,
					turnId: crypto.randomUUID(),
					userId: "user-1",
					phase,
					action: "apps.addTemplate",
					input: { blueprintId },
				}),
			);
		expect(await chat("describe")).toEqual({
			status: "ok",
			value: "Add Collect replies to this workspace",
		});
		expect(await chat("run")).toMatchObject({
			status: "ok",
			value: { name: "Collect replies", openSlots: [] },
		});
		expect(
			(await c.org1.outputs.list({ workspaceId: chatWorkspace.id })).items,
		).toMatchObject([{ kind: "sheet", title: "Replies" }]);
	});

	it("lets only a platform admin curate the Featured set", async () => {
		const blueprintId = await publishGalleryBlueprint();
		// The owning organization, another tenant and an ordinary key cannot.
		for (const client of [c.org2, c.org1, c.machine]) {
			await expect(
				client.blueprints.setFeatured({ blueprintId, featured: true }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		const platform = workspaceClient({
			context: apiKeyContext({
				env: c.env,
				organizationId: "org-1",
				scopes: ["platform:admin"],
			}),
		});
		await platform.blueprints.setFeatured({ blueprintId, featured: true });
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
			const { blueprint } = await publishBlueprint(
				c.org2.blueprints,
				"Community review",
				{
					gadgets: [],
					skills: [asset],
					requirements: { ...NO_REQUIREMENTS, steward: CARRIED_STEWARD },
				},
				"catalog",
			);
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

		it("saves a workspace's linked skill as source without its tenant row identities", async () => {
			// org-2's skill, owned by its tedi and linked to the workspace it saves.
			const SOURCE_TEDI_ID = "0b6f3a52-91c4-4e8e-8d1f-5a7c2e9b4d10";
			const SOURCE_SKILL_ID = "6e0d2b7a-48f1-4c3e-9a5b-1d2c3e4f5a6b";
			const { workspace } = await c.org2.workspaces.create({
				name: "Community reviews",
			});

			const db = c.env.db;
			await c.env.engine.query(
				"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1,'org-2','Reviewer','reviewer')",
				[SOURCE_TEDI_ID],
			);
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
			const builder = () =>
				installer(c, [
					"os:read",
					"os:author",
					"os:run",
					"os:publish",
					"os:admin",
					"tedis:update",
				]);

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
		await c.env.engine.query(
			"UPDATE os_blueprint_revisions SET definition = $1 WHERE blueprint_id = $2",
			[planted, sourceId],
		);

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
		const sourceId = await publishGalleryBlueprint("Sales Pod", "org");
		const install = () =>
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: sourceId,
				workspaceName: "Sales US",
			});
		await expect(install()).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.org2.blueprints.setVisibility({
			blueprintId: sourceId,
			visibility: "catalog",
		});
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
		await expect(install()).rejects.toMatchObject({ code: "NOT_FOUND" });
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
		// The copy and the workspace share one atomic batch, so the rollback takes the
		// blueprint with it: no orphan is committed in the importing organization.
		expect((await c.org1.blueprints.list({})).items).toHaveLength(0);
	});

	it("never binds a foreign pin to a same-slug local row: it reports missing/denied and writes nothing", async () => {
		// org-2 publishes a blueprint pinning ITS OWN skill row by id+revision.
		const foreignSkillId = "5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c";
		const { blueprint } = await publishBlueprint(
			c.org2.blueprints,
			"Ops Pod",
			{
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
			"catalog",
		);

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

		await expect(
			c.org1.blueprints.instantiateFromGallery({
				blueprintId: blueprint.id,
				workspaceName: "Ops US",
			}),
		).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
			data: {
				preflight: {
					decisions: expect.arrayContaining([
						expect.objectContaining({ kind: "skill", verdict: "denied" }),
						expect.objectContaining({
							kind: "policy_pack",
							verdict: "missing",
						}),
					]),
				},
			},
		});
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
	let c: Awaited<ReturnType<typeof clients>>;

	beforeEach(async () => {
		c = await clients();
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
	} satisfies BlueprintDefinition;

	async function publish(client: BlueprintClient, name = "Sales Pod") {
		const { blueprint } = await publishBlueprint(client, name, DEFINITION);
		return blueprint.id;
	}

	it("strips planted keys from the export and from a hostile envelope's imported row", async () => {
		const sourceId = await publish(c.org2.blueprints, "Planted Pod");
		// Keys the schema does not declare, planted directly in the stored
		// revision. zod strips them from the RESPONSE, so only the exported
		// artifact and the imported row can show whether they crossed.
		await c.env.engine.query(
			"UPDATE os_blueprint_revisions SET definition = $1 WHERE blueprint_id = $2",
			[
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
			],
		);

		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		expect(JSON.stringify(envelope)).not.toMatch(/secretBundle|PLANTED/);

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
		expect(
			JSON.parse(await storedDefinition(c, imported.blueprint.id)),
		).toEqual(envelope.definition);
	});

	it("refuses an envelope whose digest does not describe the definition it carries", async () => {
		const sourceId = await publish(c.org2.blueprints, "Digest Pod");
		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		const swapped = {
			...envelope,
			definition: {
				...envelope.definition,
				gadgets: [],
			},
		};

		await expect(
			c.org1.blueprints.import({ export: swapped }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("digest does not match"),
		});
		// Validation happens BEFORE anything is persisted.
		expect((await c.org1.blueprints.list({})).items).toHaveLength(0);
	});

	it("imports a private draft and preserves fork lineage after the source disappears", async () => {
		const sourceId = await publish(c.org2.blueprints, "Origin Pod");
		await c.org2.blueprints.setVisibility({
			blueprintId: sourceId,
			visibility: "catalog",
		});
		const { export: envelope } = await c.org2.blueprints.export({
			blueprintId: sourceId,
		});
		// The source organization is gone by the time the envelope is imported.
		await c.env.engine.query("DELETE FROM os_blueprints WHERE id = $1", [
			sourceId,
		]);
		await c.env.engine.query("DELETE FROM organizations WHERE id = 'org-2'");

		const imported = await c.org1.blueprints.import({ export: envelope });
		const read = await c.org1.blueprints.get({
			blueprintId: imported.blueprint.id,
		});
		expect(read.blueprint).toMatchObject({
			organizationId: "org-1",
			status: "draft",
			visibility: "org",
			lineage: {
				chain: [
					{
						organizationId: "org-2",
						blueprintId: sourceId,
						revisionId: envelope.source.revisionId,
						definitionSha256: envelope.source.definitionSha256,
						via: "export",
						attested: false,
					},
				],
			},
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
		const blueprintId = await publish(c.org1.blueprints);
		const other = await publishBlueprint(
			c.org1.blueprints,
			"Other Pod",
			DEFINITION,
		);

		// A blueprint another tenant owns is unreachable.
		await expect(
			c.org2.blueprints.export({ blueprintId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// A revision of a DIFFERENT blueprint in the SAME organization is not this
		// blueprint's revision, even though the org predicate is satisfied.
		await expect(
			c.org1.blueprints.export({
				blueprintId,
				revisionId: other.revision.id,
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
		const sourceId = await publish(c.org2.blueprints);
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
	let c: Awaited<ReturnType<typeof clients>>;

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

	beforeEach(async () => {
		c = await clients();
		mocks.getSkillEntryBySlug.mockReset();
		mocks.getPolicyPackBySlugForOrganization.mockReset();
		mocks.resolveConnectionAvailability.mockReset();
	});

	/** Publish revision 1, instantiate a workspace from it, then publish revision 2. */
	async function seedUpgrade() {
		mocks.getSkillEntryBySlug.mockResolvedValue(SKILL);
		const { blueprint } = await publishBlueprint(
			c.org1.blueprints,
			"Sales Pod",
			REVISION_1,
		);
		const instantiated = await c.org1.blueprints.instantiate({
			blueprintId: blueprint.id,
			workspaceName: "Sales US",
		});
		const revised = await c.org1.blueprints.revise({
			blueprintId: blueprint.id,
			definition: REVISION_2,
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
		const keepRevisions = (await c.env.engine.query(
			"SELECT revision::integer AS revision, manifest FROM os_gadget_revisions WHERE gadget_id = $1 ORDER BY revision",
			[byName.get("Keep")!.id],
		)) as { rows: { revision: number; manifest: string }[] };
		expect(
			keepRevisions.rows.map((row) => [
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
	it("installs reviewed starter content as fresh documents and workspace tasks", async () => {
		const c = await clients();
		const organizationId = crypto.randomUUID();
		await c.env.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Starter content', 'starter-content')",
			[organizationId],
		);
		await c.env.engine.query(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('starter-owner', $1, 'user-1', 'owner@example.test', 'owner', 'active')",
			[organizationId],
		);
		const context = userContext({ env: c.env, organizationId });
		const org1 = workspaceClient({ context });
		const work = createRouterClient(workItemsContractRouter, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const { workspace } = await org1.workspaces.create({
			name: "Previous onboarding",
		});
		const { output: original } = await org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "First-week checklist for Alex",
			content: {
				kind: "document",
				blocks: [
					{
						type: "checklist",
						items: [{ text: "Meet Alex on 2026-12-01", checked: true }],
					},
				],
			},
		});
		await org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Private manager notes",
		});
		const oldTask = await work.create({
			workspaceId: workspace.id,
			title: "Review the starter guide with Alex",
			accountableOwnerType: "user",
			accountableOwnerId: "user-1",
			dueDate: "2026-12-01",
		});
		const { blueprint } = await org1.blueprints.saveWorkspace({
			workspaceId: workspace.id,
			name: "First week",
			starterContent: {
				documents: [
					{ title: "First-week checklist", text: "- [x] Meet your buddy" },
					{ title: "Welcome guide", text: "Read about your first week." },
				],
				tasks: [
					"Review the starter guide",
					{
						title: "Set up your tools",
						day: 3,
						link: "https://handbook.example.test/tools",
						ask: "Priya",
					},
					"Meet the team",
				],
			},
		});
		const { revision } = await org1.blueprints.publish({
			blueprintId: blueprint.id,
		});
		const create = {
			blueprintId: blueprint.id,
			workspaceName: "Next onboarding",
		};
		await expect(org1.blueprints.instantiate(create)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		const next = await org1.blueprints.instantiate({
			...create,
			starterSetup: {
				revisionId: revision.id,
				startDate: "2027-01-11",
				buddy: "Jamie",
			},
		});
		const { items } = await org1.outputs.list({
			workspaceId: next.workspace.id,
		});
		expect(items.map(({ title }) => title).sort()).toEqual([
			"First-week checklist",
			"Onboarding setup",
			"Welcome guide",
		]);
		const checklist = items.find(
			({ title }) => title === "First-week checklist",
		)!;
		expect(checklist.id).not.toBe(original.id);
		const { currentRevision } = await org1.outputs.get({
			outputId: checklist.id,
		});
		expect(currentRevision).toMatchObject({
			revision: 1,
			accessEnvelope: { version: 1, sources: [] },
			content: {
				kind: "document",
				blocks: [
					{
						type: "checklist",
						items: [{ text: "Meet your buddy", checked: false }],
					},
				],
			},
		});
		const setup = items.find(({ title }) => title === "Onboarding setup")!;
		expect(
			(await org1.outputs.get({ outputId: setup.id })).currentRevision.content,
		).toMatchObject({
			blocks: [{ text: "Start date: 2027-01-11" }, { text: "Buddy: Jamie" }],
		});
		const { data } = await work.list({
			workspaceId: next.workspace.id,
			openOnly: true,
		});
		expect(data.map(({ title }) => title).sort()).toEqual([
			"Meet the team",
			"Review the starter guide",
			"Set up your tools",
		]);
		for (const task of data) {
			expect(task.id).not.toBe(oldTask.id);
			expect(task).toMatchObject({
				disposition: "proposed",
				accountableOwnerId: null,
			});
		}

		await c.env.engine.query(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('starter-sam', $1, 'sam-user', 'sam@example.test', 'member', 'active')",
			[organizationId],
		);
		const forSam = await org1.blueprints.instantiate({
			blueprintId: blueprint.id,
			workspaceName: "Sam's first week",
			starterSetup: {
				revisionId: revision.id,
				startDate: "2027-01-30",
				buddy: "Jamie",
				memberUserId: "sam-user",
			},
		});
		const { data: samTasks } = await work.list({
			workspaceId: forSam.workspace.id,
			openOnly: true,
		});
		const tools = samTasks.find(({ title }) => title === "Set up your tools")!;
		// Day 1 is the start date, so day 3 crosses into February.
		expect(tools).toMatchObject({
			disposition: "accepted",
			accountableOwnerId: "sam-user",
			dueDate: "2027-02-01",
		});
		expect(tools.description).toContain("https://handbook.example.test/tools");
		expect(tools.description).toContain(
			"No access to something this needs? Ask Priya.",
		);
		const sam = createRouterClient(workItemsContractRouter, {
			context: userContext({
				env: c.env,
				organizationId,
				sub: "sam-user",
			}),
			interceptors: [workspaceTestRequest],
		});
		// A member hands their task in; an owner or admin closes it.
		await expect(sam.complete({ id: tools.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const handedIn = await sam.handInHumanTask({
			id: tools.id,
			expectedVersion: tools.version,
		});
		const done = await work.complete({
			id: tools.id,
			expectedHandInVersion: handedIn.version,
		});
		expect(done.disposition).toBe("completed");
		await expect(
			sam.list({ workspaceId: forSam.workspace.id, openOnly: true }),
		).resolves.toMatchObject({ data: { length: 2 } });
	});

	it("freezes committed runtime files and installs independent apps without workspace data", async () => {
		mocks.resolveConnectionAvailability.mockResolvedValue({
			connected: false,
			cause: "no_token",
			missingScopes: [],
		});
		const c = await clients();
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
		const db = c.env.db;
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
		const { workspaceChatAction } =
			await import("../../services/workspace-chat-action");
		await expect(
			withCoreStore(c.env, () =>
				workspaceChatAction(c.env, {
					organizationId: "org-1",
					userId: "user-1",
					workspaceId: workspace.id,
					turnId: crypto.randomUUID(),
					phase: "describe",
					action: "blueprints.setVisibility",
					input: { blueprintId: saved.blueprint.id, visibility: "org" },
				}),
			),
		).resolves.toMatchObject({
			status: "refused",
			message: expect.stringContaining("published templates"),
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

	it("refuses corrupt saved data or missing runtime code without leaving a blueprint", async () => {
		const c = await clients();
		const broken = await c.org1.workspaces.create({ name: "Broken resource" });
		await c.env.db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: broken.workspace.id,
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
				workspaceId: broken.workspace.id,
				name: "Broken blueprint",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Resource slot source"),
		});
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
		await c.env.db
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
		const c = await clients();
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
		await c.env.db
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
