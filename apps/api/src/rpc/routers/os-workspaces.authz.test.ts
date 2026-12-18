import { projects } from "@tedix/db/schema/projects";
import { validateAppSourceFixture } from "../../../test/app-source-validation-fixture";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import blueprint from "../../../../os/dev/demo-pack/work-blueprint.json";
import { policyPacks } from "@tedix/db/schema/control-plane";
/**
 * Role-matrix authorization for the Tedix OS workspace surface: every
 * procedure group rides its least-privilege os:* verb (os:read, os:author,
 * os:run, os:publish, os:admin), settings:manage remains sufficient for every
 * verb, API-key machine contexts keep the apps:read / apps:write planes, and
 * cross-tenant overrides stay fail-closed on token permission claims.
 */

import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { workSourceManifest } from "@tedix/api-contract/assets/work-view-blueprint";
import { ACTIVITY_FEED_ENTRY } from "@tedix/api-contract/schemas/os-activity-feed";
import * as workspaceQueries from "@tedix/db/queries/os-workspaces/workspaces";
import { auditEvents } from "@tedix/db/schema/audit-events";
import {
	osReviewBatches,
	osShareSkillReadGrants,
	osShareLinks,
	osShareSessions,
} from "@tedix/db/schema/os-shares";
import {
	osWorkspaceProjects,
	osCollaborationProposals,
	osBlueprintRevisions,
	osBlueprints,
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetExecutions,
	osGadgetRevisions,
	osGadgets,
	osWorkspaceSummaries,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { tedis } from "@tedix/db/schema/tedis";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import { canonicalDigest } from "../../lib/blueprint-digest";
import * as cfImages from "../../lib/cf-images";
import { bindTestContexts, type UserContextOptions } from "../test-context";
import { osWorkspacesContractRouter } from "./os-workspaces";

const WORKSPACE_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

function createEnv(): CloudflareEnv {
	const sqlite = new DatabaseSync(":memory:");
	// The router binds the caller's organization into every predicate, so the
	// fixture keeps FKs off. The gallery join reads organizations.id/name only.
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			projects,
			tedis,
			osWorkspaceProjects,
			osCollaborationProposals,
			osShareSkillReadGrants,
			osReviewBatches,
			policyPacks,
			osWorkspaces,
			osWorkspaceSummaries,
			osWorkspaceResources,
			osGadgets,
			osGadgetRevisions,
			osGadgetCode,
			osGadgetCodeBlobs,
			osGadgetExecutions,
			osBlueprints,
			osBlueprintRevisions,
			osOutputs,
			osOutputRevisions,
			osShareLinks,
			osShareSessions,
			userConfigs,
			auditEvents,
		),
	);
	sqlite.exec(`
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, slug TEXT DEFAULT 'fictional', type TEXT DEFAULT 'organization', descope_tenant_id TEXT, logo_url TEXT);
		INSERT INTO organizations (id, name) VALUES ('org-1', 'First Org');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('${WORKSPACE_ID}', 'org-1', 'Runner', 'runner');
	`);
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES('example-onboarding','Example','work-onboarding','system','shared','active',1,'2026-01-01T00:00:00Z','example-admin',?)",
		)
		.run(
			JSON.stringify({ workOnboarding: { version: 1, definition: blueprint } }),
		);
	workspaceOutputFixture(sqlite);
	return {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
}

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-workspaces",
});

function userClient(
	env: CloudflareEnv,
	permissions: string[],
	options?: Pick<
		UserContextOptions,
		"sub" | "userRole" | "crossTenantOverrideActive"
	>,
) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: userContext({ env, permissions, ...options }),
	});
}

function apiKeyClient(env: CloudflareEnv, scopes: string[]) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: apiKeyContext({ env, scopes }),
	});
}

/** Seed a workspace with one runnable gadget using full settings authority. */
async function seedGadget(env: CloudflareEnv) {
	const admin = userClient(env, ["settings:manage"]);
	const { workspace } = await admin.workspaces.create({ name: "Ops" });
	const { gadget } = await admin.gadgets.create({
		workspaceId: workspace.id,
		name: "Runner",
	});
	await admin.gadgets.revise({
		workspaceId: workspace.id,
		gadgetId: gadget.id,
		manifest: { entry: "main.ts", capabilities: [] },
	});
	return { workspaceId: workspace.id, gadgetId: gadget.id };
}

/**
 * A minimal, VALID export envelope. Digest, key set, and field shapes come from
 * the real producer (src/services/os-blueprint-portability.ts), so a rejection
 * in these tests can only be the authorization gate, never a malformed input.
 */
async function exportEnvelope() {
	const definition = {
		gadgets: [{ name: "CRM", manifest: { entry: "crm.ts", capabilities: [] } }],
		requirements: null,
	};
	return {
		envelopeVersion: 1 as const,
		exportedAt: "2026-08-17T12:00:00.000Z",
		exportedByKind: "user" as const,
		source: {
			organizationId: "org-2",
			organizationName: "Second Org",
			blueprintId: "8b9c0d1e-2f3a-4b5c-8d6e-7f8a9b0c1d2e",
			blueprintName: "Imported Pod",
			revisionId: "9c0d1e2f-3a4b-4c5d-8e6f-8a9b0c1d2e3f",
			revision: 1,
			definitionSha256: await canonicalDigest(definition),
			forkedAt: "2026-08-17T12:00:00.000Z",
			via: "export" as const,
			attested: true,
		},
		blueprint: {
			name: "Imported Pod",
			description: null,
			status: "published" as const,
		},
		revision: {
			revision: 1,
			createdAt: "2026-08-17T11:00:00.000Z",
			publishedAt: "2026-08-17T11:30:00.000Z",
			createdByKind: "user" as const,
		},
		definition,
		lineage: null,
	};
}

/** Seed a blueprint carrying one unpublished revision. */
async function seedBlueprint(env: CloudflareEnv) {
	const admin = userClient(env, ["settings:manage"]);
	const { blueprint } = await admin.blueprints.create({ name: "Sales Pod" });
	await admin.blueprints.revise({
		blueprintId: blueprint.id,
		definition: { gadgets: [{ name: "CRM", manifest: { entry: "crm.ts" } }] },
	});
	return blueprint.id;
}

describe("os-workspaces verb matrix", () => {
	it("lets a member install Work defaults once, scoped to their organization", async () => {
		const env = createEnv();
		await expect(
			userClient(env, ["os:read"]).gadgets.installWorkDefaults({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const member = userClient(env, ["os:read", "os:author", "os:run"], {
			userRole: "member",
		});
		const first = await member.gadgets.installWorkDefaults({});
		expect(await member.gadgets.installWorkDefaults({})).toEqual(first);
		expect((await member.gadgets.workApps({ limit: 100 })).items).toHaveLength(
			2,
		);
		await expect(
			member.gadgets.installWorkDefaults({
				organizationId: "org-2",
			} as never),
		).rejects.toThrow();
	});

	it("finds and revises the installed Activity app after 100 other Work apps", async () => {
		const env = createEnv();
		env.TEDI_SERVICE = { fetch: validateAppSourceFixture } as Fetcher;
		const client = userClient(env, ["settings:manage"]);
		const { workspace } = await client.workspaces.create({
			name: "Other Work apps",
			visibility: "org",
		});
		for (let index = 0; index < 100; index++) {
			const { gadget } = await client.gadgets.create({
				workspaceId: workspace.id,
				name: `Work app ${index}`,
			});
			await client.gadgets.revise({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest: { entry: "example.ts", navigation: { work: "deck" } },
			});
		}

		const { workspaceId } = await client.gadgets.installWorkDefaults({});
		const page = { limit: 100, organizationOnly: true };
		const unfiltered = await client.gadgets.workApps(page);
		expect(unfiltered.truncated).toBe(true);
		expect(
			unfiltered.items.every((item) => item.gadget.workspaceId !== workspaceId),
		).toBe(true);

		const { items } = await client.gadgets.workApps({
			...page,
			entry: ACTIVITY_FEED_ENTRY,
		});
		expect(items).toHaveLength(1);
		const { gadget, currentRevision } = items[0]!;
		expect(gadget.workspaceId).toBe(workspaceId);
		const { manifest } = currentRevision;
		expect(manifest.navigation?.work).toBe("feed");
		const { code } = await client.gadgets.getCode({
			workspaceId,
			gadgetId: gadget.id,
			revisionId: currentRevision.id,
		});
		expect(code).toBeDefined();
		const saved = await client.gadgets.revise({
			workspaceId,
			gadgetId: gadget.id,
			expectedRevision: currentRevision.revision,
			manifest: {
				...manifest,
				config: {
					...manifest.config,
					settings: {
						workView: "feed",
						workConfig: {
							...workSourceManifest(manifest).config,
							pageSize: 15,
						},
					},
				},
			},
			files: code!.files,
		});
		expect(workSourceManifest(saved.revision.manifest).config?.pageSize).toBe(
			15,
		);
	});

	it("rejects a user with no OS permission from reads and writes", async () => {
		const client = userClient(createEnv(), []);

		await expect(client.workspaces.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client.workspaces.create({ name: "Ops" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(client.blueprints.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		// The gallery is org-agnostic but never permission-agnostic.
		await expect(client.blueprints.gallery({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client.blueprints.galleryStarter({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.blueprints.preflight({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("os:read lists and gets but cannot author, run, publish, or delete", async () => {
		const env = createEnv();
		const reader = userClient(env, ["os:read"]);

		await expect(reader.workspaces.list({})).resolves.toEqual({
			items: [],
			truncated: false,
		});
		await expect(reader.workspacePreferences.list({})).resolves.toEqual({
			items: [],
		});
		await expect(reader.blueprints.list({})).resolves.toEqual({
			items: [],
			truncated: false,
		});
		await expect(reader.blueprints.gallery({})).resolves.toEqual({
			items: [],
		});
		// os:read clears the gate; a missing starter then fails on the read.
		await expect(
			reader.blueprints.galleryStarter({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(reader.outputs.list({})).resolves.toEqual({
			items: [],
			truncated: false,
			nextOffset: null,
		});
		// Dependency preflight is a read: it resolves rows, never mints authority.
		const blueprintId = await seedBlueprint(env);
		await expect(
			reader.blueprints.preflight({ blueprintId }),
		).resolves.toMatchObject({
			preflight: { status: "not_configured", instantiateAllowed: true },
		});
		// Export is a pure projection of a blueprint the reader can already read.
		await expect(
			reader.blueprints.export({ blueprintId }),
		).resolves.toMatchObject({ export: { envelopeVersion: 1 } });
		// The upgrade preview is a read too: os:read clears the gate and the call
		// then fails on the missing workspace, not on authorization.
		await expect(
			reader.workspaces.previewBlueprintUpgrade({ workspaceId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await expect(
			reader.blueprints.import({ export: await exportEnvelope() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.workspaces.decideBlueprintUpgrade({
				workspaceId: WORKSPACE_ID,
				decision: "stay_pinned",
				candidateRevisionId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.workspaces.create({ name: "Ops" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.workspaces.update({
				workspaceId: WORKSPACE_ID,
				name: "Renamed",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.outputs.create({
				kind: "document",
				title: "Brief",
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.gadgets.run({
				workspaceId: WORKSPACE_ID,
				gadgetId: WORKSPACE_ID,
				tediId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.blueprints.publish({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			reader.gadgets.delete({
				workspaceId: WORKSPACE_ID,
				gadgetId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("os:author authors workspaces, gadgets, outputs, and blueprint drafts but cannot read, run, publish, or delete", async () => {
		const env = createEnv();
		const author = userClient(env, ["os:author"]);

		const { workspace } = await author.workspaces.create({ name: "Ops" });
		await expect(
			author.workspaces.update({
				workspaceId: workspace.id,
				name: "Operations",
			}),
		).resolves.toMatchObject({ workspace: { name: "Operations" } });
		const { gadget } = await author.gadgets.create({
			workspaceId: workspace.id,
			name: "Runner",
		});
		await expect(
			author.gadgets.revise({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest: { entry: "main.ts" },
			}),
		).resolves.toMatchObject({ revision: { revision: 1 } });
		const { output } = await author.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Brief",
			content: { kind: "document", blocks: [] },
		});
		await expect(
			author.outputs.patchDocument({
				outputId: output.id,
				ops: [
					{ op: "insert", index: 0, block: { type: "paragraph", text: "hi" } },
				],
			}),
		).resolves.toMatchObject({ revision: { revision: 2 } });
		const { blueprint } = await author.blueprints.create({ name: "Pod" });
		await expect(
			author.blueprints.revise({
				blueprintId: blueprint.id,
				definition: { gadgets: [] },
			}),
		).resolves.toMatchObject({ revision: { revision: 1 } });

		// Importing an export envelope authors a new draft blueprint.
		await expect(
			author.blueprints.import({ export: await exportEnvelope() }),
		).resolves.toMatchObject({
			blueprint: { name: "Imported Pod", status: "draft", visibility: "org" },
		});

		await expect(author.workspaces.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		// Export is a read, and authoring is not reading.
		await expect(
			author.blueprints.export({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			author.gadgets.run({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				tediId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			author.blueprints.publish({ blueprintId: blueprint.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			author.gadgets.delete({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("os:run admits governed Gadget requests, nothing else", async () => {
		const env = createEnv();
		const seeded = await seedGadget(env);
		const runner = userClient(env, ["os:run"], { sub: "runner-1" });

		const { execution } = await runner.gadgets.run({
			workspaceId: seeded.workspaceId,
			gadgetId: seeded.gadgetId,
			tediId: WORKSPACE_ID,
			capabilities: ["test:undeclared"],
		});
		expect(execution).toMatchObject({
			status: "denied",
			createdById: "runner-1",
		});

		await expect(runner.workspaces.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			runner.gadgets.create({
				workspaceId: seeded.workspaceId,
				name: "Another",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			runner.gadgets.delete({
				workspaceId: seeded.workspaceId,
				gadgetId: seeded.gadgetId,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("os:publish publishes, gates visibility, and instantiates, nothing else", async () => {
		const env = createEnv();
		const blueprintId = await seedBlueprint(env);
		const publisher = userClient(env, ["os:publish"]);

		await expect(
			publisher.blueprints.publish({ blueprintId }),
		).resolves.toMatchObject({ blueprint: { status: "published" } });
		await expect(
			publisher.blueprints.setVisibility({
				blueprintId,
				visibility: "catalog",
			}),
		).resolves.toMatchObject({ blueprint: { visibility: "catalog" } });
		await expect(
			publisher.blueprints.instantiate({
				blueprintId,
				workspaceName: "Sales EU",
			}),
		).resolves.toMatchObject({ workspace: { name: "Sales EU" } });
		await expect(
			publisher.blueprints.instantiateFromGallery({
				blueprintId,
				workspaceName: "Sales US",
			}),
		).resolves.toMatchObject({ workspace: { name: "Sales US" } });

		// Deciding an upgrade re-pins a workspace onto a published revision, so it
		// rides the publish verb: os:publish clears the gate and the call then
		// fails on the missing workspace, not on authorization.
		await expect(
			publisher.workspaces.decideBlueprintUpgrade({
				workspaceId: WORKSPACE_ID,
				decision: "stay_pinned",
				candidateRevisionId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await expect(
			publisher.blueprints.create({ name: "Another" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			publisher.blueprints.import({ export: await exportEnvelope() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			publisher.blueprints.revise({
				blueprintId,
				definition: { gadgets: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(publisher.blueprints.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("os:admin permanently deletes inactive resources, nothing else", async () => {
		const env = createEnv();
		const seeded = await seedGadget(env);
		const destroyer = userClient(env, ["os:admin"]);

		await expect(
			destroyer.gadgets.create({
				workspaceId: seeded.workspaceId,
				name: "Another",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(destroyer.workspaces.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			destroyer.gadgets.run({
				workspaceId: seeded.workspaceId,
				gadgetId: seeded.gadgetId,
				tediId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			destroyer.gadgets.delete({
				workspaceId: seeded.workspaceId,
				gadgetId: seeded.gadgetId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("settings:manage remains sufficient for every verb group", async () => {
		const env = createEnv();
		const admin = userClient(env, ["settings:manage"]);

		const { workspace } = await admin.workspaces.create({ name: "Ops" });
		await expect(admin.workspaces.list({})).resolves.toMatchObject({
			items: [{ id: workspace.id }],
		});
		const { gadget } = await admin.gadgets.create({
			workspaceId: workspace.id,
			name: "Runner",
		});
		await admin.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: { entry: "main.ts" },
		});
		const { execution } = await admin.gadgets.run({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			tediId: WORKSPACE_ID,
			capabilities: ["test:undeclared"],
		});
		expect(execution.status).toBe("denied");
		const { blueprint } = await admin.blueprints.create({ name: "Pod" });
		await admin.blueprints.revise({
			blueprintId: blueprint.id,
			definition: { gadgets: [] },
		});
		await expect(
			admin.blueprints.publish({ blueprintId: blueprint.id }),
		).resolves.toMatchObject({ blueprint: { status: "published" } });
		await admin.gadgets.archive({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
		});
		await expect(
			admin.gadgets.delete({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
			}),
		).resolves.toEqual({ deleted: true });
	});

	it("under a cross-tenant override, token os:*/settings claims are distrusted; only the resolved membership role authorizes", async () => {
		const env = createEnv();
		const impostor = userClient(env, ["settings:manage", "os:read"], {
			crossTenantOverrideActive: true,
		});
		await expect(impostor.workspaces.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		const member = userClient(env, ["settings:manage", "os:read"], {
			crossTenantOverrideActive: true,
			userRole: "admin",
		});
		await expect(member.workspaces.list({})).resolves.toEqual({
			items: [],
			truncated: false,
		});
	});
});

describe("os-workspaces machine plane (unchanged)", () => {
	it("rejects an API key without apps:read from reads", async () => {
		const client = apiKeyClient(createEnv(), []);

		await expect(client.workspaces.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client.gadgets.list({ workspaceId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(client.blueprints.gallery({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client.blueprints.galleryStarter({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(client.outputs.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client.executions.list({
				workspaceId: WORKSPACE_ID,
				gadgetId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("apps:read reads and apps:write spans every OS write verb", async () => {
		const env = createEnv();
		const writer = apiKeyClient(env, ["apps:write"]);
		const reader = apiKeyClient(env, ["apps:read"]);
		await expect(reader.workspacePreferences.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		const { workspace } = await writer.workspaces.create({ name: "Ops" });
		const { gadget } = await writer.gadgets.create({
			workspaceId: workspace.id,
			name: "Runner",
		});
		await writer.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: { entry: "main.ts" },
		});
		const { execution } = await writer.gadgets.run({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			tediId: WORKSPACE_ID,
			capabilities: ["test:undeclared"],
		});
		expect(execution.status).toBe("denied");
		const { blueprint } = await writer.blueprints.create({ name: "Pod" });
		await writer.blueprints.revise({
			blueprintId: blueprint.id,
			definition: { gadgets: [] },
		});
		await expect(
			writer.blueprints.publish({ blueprintId: blueprint.id }),
		).resolves.toMatchObject({ blueprint: { status: "published" } });
		await writer.gadgets.archive({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
		});
		await expect(
			writer.gadgets.delete({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
			}),
		).resolves.toEqual({ deleted: true });

		await expect(reader.workspaces.list({})).resolves.toMatchObject({
			items: [{ id: workspace.id }],
		});
		await expect(
			reader.workspaces.create({ name: "No" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("rejects a read-only API key from every write verb", async () => {
		const client = apiKeyClient(createEnv(), ["apps:read"]);

		await expect(
			client.workspaces.create({ name: "Ops" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.workspaces.archive({ workspaceId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.gadgets.revise({
				workspaceId: WORKSPACE_ID,
				gadgetId: WORKSPACE_ID,
				manifest: { entry: "main.ts" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.gadgets.run({
				workspaceId: WORKSPACE_ID,
				gadgetId: WORKSPACE_ID,
				tediId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.gadgets.delete({
				workspaceId: WORKSPACE_ID,
				gadgetId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.blueprints.publish({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.blueprints.instantiate({
				blueprintId: WORKSPACE_ID,
				workspaceName: "Ops",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.blueprints.setVisibility({
				blueprintId: WORKSPACE_ID,
				visibility: "catalog",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.blueprints.instantiateFromGallery({
				blueprintId: WORKSPACE_ID,
				workspaceName: "Ops",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.outputs.create({
				kind: "document",
				title: "Brief",
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.outputs.revise({
				outputId: WORKSPACE_ID,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.outputs.patch({
				outputId: WORKSPACE_ID,
				baseRevision: 1,
				patch: {
					kind: "document",
					ops: [{ op: "set", path: ["blocks"], value: [] }],
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.outputs.patchDocument({
				outputId: WORKSPACE_ID,
				ops: [{ op: "delete", index: 0 }],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.outputs.setSheetRange({
				outputId: WORKSPACE_ID,
				startRow: 0,
				startColumn: 0,
				cells: [["x"]],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.outputs.export({ outputId: WORKSPACE_ID, format: "pdf" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.blueprints.import({ export: await exportEnvelope() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.workspaces.decideBlueprintUpgrade({
				workspaceId: WORKSPACE_ID,
				decision: "stay_pinned",
				candidateRevisionId: WORKSPACE_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("workspace icon", () => {
	const ICON = btoa(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#FF4500" d="M0 0h24v24H0z"/></svg>',
	);

	function iconEnv() {
		return {
			...createEnv(),
			CF_ACCOUNT_ID: "account",
			CF_IMAGES_TOKEN: "token",
			CF_ACCOUNT_HASH: "hash",
		} as CloudflareEnv;
	}

	function stubImages(beforeUploadResponse?: () => Promise<void>) {
		const calls: Array<{ method: string; url: string }> = [];
		const storedIds = new Set<string>();
		let next = 0;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const method = init?.method ?? "GET";
				const url = String(input);
				calls.push({ method, url });
				if (method === "POST") {
					const id = String(next++).padStart(32, "0");
					storedIds.add(id);
					await beforeUploadResponse?.();
					return Response.json({ success: true, result: { id }, errors: [] });
				}
				if (method === "DELETE") {
					storedIds.delete(url.slice(url.lastIndexOf("/") + 1));
				}
				return Response.json({ success: true, result: {}, errors: [] });
			});
		return { calls, storedIds, restore: () => fetchSpy.mockRestore() };
	}

	it("lets an editor set, replace and remove an icon, cleaning up the old image", async () => {
		const env = iconEnv();
		const author = userClient(env, ["os:author"]);
		const { workspace } = await author.workspaces.create({ name: "Ops" });
		const images = stubImages();
		try {
			const first = await author.workspaces.setIcon({
				workspaceId: workspace.id,
				contentType: "image/svg+xml",
				fileData: ICON,
			});
			expect(first.workspace.iconUrl).toBe(
				"https://imagedelivery.net/hash/00000000000000000000000000000000/public",
			);
			const second = await author.workspaces.setIcon({
				workspaceId: workspace.id,
				contentType: "image/svg+xml",
				fileData: ICON,
			});
			expect(second.workspace.iconUrl).toContain(
				"00000000000000000000000000000001",
			);
			const removed = await author.workspaces.removeIcon({
				workspaceId: workspace.id,
			});
			expect(removed.workspace.iconUrl).toBeNull();
			expect(
				images.calls
					.filter((call) => call.method === "DELETE")
					.map((call) => call.url),
			).toEqual([
				expect.stringMatching(
					/\/images\/v1\/00000000000000000000000000000000$/,
				),
				expect.stringMatching(
					/\/images\/v1\/00000000000000000000000000000001$/,
				),
			]);
		} finally {
			images.restore();
		}
	});

	it("deletes the newly uploaded image when the icon save rejects", async () => {
		const env = iconEnv();
		const author = userClient(env, ["os:author"]);
		const { workspace } = await author.workspaces.create({ name: "Ops" });
		const images = stubImages();
		const saveError = new Error("icon save failed");
		const update = vi
			.spyOn(workspaceQueries, "updateOsWorkspace")
			.mockRejectedValueOnce(saveError);
		const deleteImage = vi.spyOn(cfImages, "deleteCfImage");
		try {
			await expect(
				author.workspaces.setIcon({
					workspaceId: workspace.id,
					contentType: "image/svg+xml",
					fileData: ICON,
				}),
			).rejects.toBe(saveError);
			expect(deleteImage).toHaveBeenCalledExactlyOnceWith(
				env,
				"00000000000000000000000000000000",
			);
		} finally {
			deleteImage.mockRestore();
			update.mockRestore();
			images.restore();
		}
	});

	it("keeps only the winning image when two uploads replace the same icon", async () => {
		const env = iconEnv();
		const author = userClient(env, ["os:author", "os:read"]);
		const { workspace } = await author.workspaces.create({ name: "Ops" });
		const input = {
			workspaceId: workspace.id,
			contentType: "image/svg+xml" as const,
			fileData: ICON,
		};
		const bothUploaded = Promise.withResolvers<void>();
		let uploads = 0;
		const images = stubImages(async () => {
			uploads += 1;
			if (uploads === 1) return; // Seed the icon both replacements will read.
			if (uploads === 3) bothUploaded.resolve();
			await bothUploaded.promise;
		});
		try {
			await author.workspaces.setIcon(input);
			const results = await Promise.allSettled([
				author.workspaces.setIcon(input),
				author.workspaces.setIcon(input),
			]);
			const winner = results.find((result) => result.status === "fulfilled");
			expect(
				results.find((result) => result.status === "rejected"),
			).toMatchObject({
				reason: { code: "CONFLICT" },
			});
			const winningUrl = winner?.value.workspace.iconUrl;
			expect(winningUrl).toBeTruthy();
			const current = await author.workspaces.get({
				workspaceId: workspace.id,
			});
			expect(current.workspace.iconUrl).toBe(winningUrl);
			expect([...images.storedIds]).toEqual([
				cfImages.extractImageId(winningUrl),
			]);
		} finally {
			images.restore();
		}
	});

	it("refuses readers and unsafe or mislabelled files without storing anything", async () => {
		const env = iconEnv();
		const admin = userClient(env, ["settings:manage"]);
		const { workspace } = await admin.workspaces.create({ name: "Ops" });
		const reader = userClient(env, ["os:read"]);
		const images = stubImages();
		try {
			await expect(
				reader.workspaces.setIcon({
					workspaceId: workspace.id,
					contentType: "image/svg+xml",
					fileData: ICON,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				reader.workspaces.removeIcon({ workspaceId: workspace.id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				admin.workspaces.setIcon({
					workspaceId: workspace.id,
					contentType: "image/svg+xml",
					fileData: btoa(
						'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
					),
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				admin.workspaces.setIcon({
					workspaceId: workspace.id,
					contentType: "image/png",
					fileData: ICON,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(images.calls).toEqual([]);
			expect(
				(await admin.workspaces.get({ workspaceId: workspace.id })).workspace
					.iconUrl,
			).toBeNull();
		} finally {
			images.restore();
		}
	});
});

it("requires a verified machine agent for detached output archiving", async () => {
	const env = createEnv();
	const input = {
		workItemId: WORKSPACE_ID,
		attemptId: WORKSPACE_ID,
		executionIds: [WORKSPACE_ID],
	};
	for (const client of [
		userClient(env, ["settings:manage"]),
		apiKeyClient(env, ["mcp:apps.admin"]),
	]) {
		await expect(
			client.executions.archiveDetachedOutputs(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	}
});
