import { validateAppSourceFixture } from "../../../test/app-source-validation-fixture";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import blueprint from "../../../../os/dev/demo-pack/work-blueprint.json";
/**
 * Role-matrix authorization for the Tedix OS workspace surface: every
 * procedure group rides its least-privilege os:* verb (os:read, os:author,
 * os:run, os:publish, os:admin).
 * API-key machine contexts keep the apps:read / apps:write planes, and
 * cross-tenant overrides stay fail-closed on token permission claims.
 */

import { createRouterClient } from "@orpc/server";
import { workSourceManifest } from "@tedix/api-contract/assets/work-view-blueprint";
import { ACTIVITY_FEED_ENTRY } from "@tedix/api-contract/schemas/os-activity-feed";
import * as workspaceQueries from "@tedix/db/queries/os-workspaces/workspaces";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as cfImages from "../../lib/cf-images";
import { bindTestContexts, type UserContextOptions } from "../test-context";
import { osWorkspacesContractRouter } from "./os-workspaces";

const workspacePermissions = [
	"os:read",
	"os:author",
	"os:run",
	"os:publish",
	"os:admin",
];
const WORKSPACE_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

async function createEnv() {
	const { db, engine, url } = await createWorkspaceTestCore("org-1");
	await engine.exec(`
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('${WORKSPACE_ID}', 'org-1', 'Runner', 'runner');
	`);
	await engine.query(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES('example-onboarding','Example','work-onboarding','system','shared','active',1,'2026-01-01T00:00:00Z','example-admin',$1)",
		[JSON.stringify({ workOnboarding: { version: 1, definition: blueprint } })],
	);
	workspaceOutputFixture(db);
	return {
		testDb: db,
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv & { testDb: typeof db };
}
type TestEnv = Awaited<ReturnType<typeof createEnv>>;

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-workspaces",
});

function userClient(
	env: TestEnv,
	permissions: string[],
	options?: Pick<
		UserContextOptions,
		"sub" | "userRole" | "crossTenantOverrideActive"
	>,
) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: userContext({ env, db: env.testDb, permissions, ...options }),
		interceptors: [workspaceTestRequest],
	});
}

function apiKeyClient(env: TestEnv, scopes: string[]) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: apiKeyContext({ env, db: env.testDb, scopes }),
		interceptors: [workspaceTestRequest],
	});
}

type WorkspaceClient = ReturnType<typeof userClient>;

async function seedGadget(client: WorkspaceClient) {
	const { workspace } = await client.workspaces.create({ name: "Ops" });
	const { gadget } = await client.gadgets.create({
		workspaceId: workspace.id,
		name: "Runner",
	});
	await client.gadgets.revise({
		workspaceId: workspace.id,
		gadgetId: gadget.id,
		manifest: { entry: "main.ts", capabilities: [] },
	});
	return { workspaceId: workspace.id, gadgetId: gadget.id };
}

async function seedBlueprint(client: WorkspaceClient) {
	const { blueprint } = await client.blueprints.create({ name: "Sales Pod" });
	await client.blueprints.revise({
		blueprintId: blueprint.id,
		definition: { gadgets: [{ name: "CRM", manifest: { entry: "crm.ts" } }] },
	});
	return blueprint.id;
}

async function blueprintImportInput(env: TestEnv) {
	const admin = userClient(env, workspacePermissions);
	const blueprintId = await seedBlueprint(admin);
	await admin.blueprints.publish({ blueprintId });
	return admin.blueprints.export({ blueprintId });
}

describe("os-workspaces verb matrix", () => {
	it("lets a member install Work defaults only in their organization", async () => {
		const env = await createEnv();
		await expect(
			userClient(env, ["os:read"]).gadgets.installWorkDefaults({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const member = userClient(env, ["os:author"], {
			userRole: "member",
		});
		await member.gadgets.installWorkDefaults({});
		await expect(
			member.gadgets.installWorkDefaults({
				organizationId: "org-2",
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("finds and revises the installed Activity app after 100 other Work apps", async () => {
		const env = await createEnv();
		env.TEDI_SERVICE = { fetch: validateAppSourceFixture } as Fetcher;
		const client = userClient(env, workspacePermissions);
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
		const { code } = await client.gadgets.getCode({
			workspaceId,
			gadgetId: gadget.id,
			revisionId: currentRevision.id,
		});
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
		const client = userClient(await createEnv(), []);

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
		await expect(client.blueprints.appStarters({})).rejects.toMatchObject({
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
		const env = await createEnv();
		const reader = userClient(env, ["os:read"]);

		await reader.workspaces.list({});
		await reader.workspacePreferences.list({});
		await reader.blueprints.list({});
		await reader.blueprints.gallery({});
		await reader.blueprints.appStarters({});
		await reader.outputs.list({});
		// os:read clears the gate; a missing starter then fails on the read.
		await expect(
			reader.blueprints.galleryStarter({ blueprintId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// Dependency preflight is a read: it resolves rows, never mints authority.
		const blueprintId = await seedBlueprint(
			userClient(env, workspacePermissions),
		);
		await reader.blueprints.preflight({ blueprintId });
		const exportInput = await reader.blueprints.export({ blueprintId });
		// The upgrade preview is a read too: os:read clears the gate and the call
		// then fails on the missing workspace, not on authorization.
		await expect(
			reader.workspaces.previewBlueprintUpgrade({ workspaceId: WORKSPACE_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await expect(reader.blueprints.import(exportInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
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
		const env = await createEnv();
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
			author.blueprints.import({
				...(await blueprintImportInput(env)),
				name: "Imported Pod",
			}),
		).resolves.toMatchObject({
			blueprint: { status: "draft" },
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
		const env = await createEnv();
		const seeded = await seedGadget(userClient(env, workspacePermissions));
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
		const env = await createEnv();
		const admin = userClient(env, workspacePermissions);
		const blueprintId = await seedBlueprint(admin);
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
			publisher.blueprints.import(
				await admin.blueprints.export({ blueprintId }),
			),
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

	it("os:admin can reach the delete guard but cannot author, read, or run", async () => {
		const env = await createEnv();
		const seeded = await seedGadget(userClient(env, workspacePermissions));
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

	it("under a cross-tenant override, token os:*/settings claims are distrusted; only the resolved membership role authorizes", async () => {
		const env = await createEnv();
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
		await member.workspaces.list({});
	});
});

describe("os-workspaces API key scopes", () => {
	it("rejects an API key without apps:read from reads", async () => {
		const client = apiKeyClient(await createEnv(), []);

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

	it("apps:read cannot read personal preferences", async () => {
		const reader = apiKeyClient(await createEnv(), ["apps:read"]);
		await expect(reader.workspacePreferences.list({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("rejects a read-only API key from every write verb", async () => {
		const env = await createEnv();
		const client = apiKeyClient(env, ["apps:read"]);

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
			client.blueprints.import(await blueprintImportInput(env)),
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

it("rejects workspace reads with only settings access", async () => {
	const client = userClient(await createEnv(), ["settings:manage"]);
	await expect(client.workspaces.list({})).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});

it.each([
	{
		name: "explicit OS permissions",
		clients: (env: TestEnv) => {
			const admin = userClient(env, workspacePermissions);
			return { writer: admin, reader: admin };
		},
	},
	{
		name: "apps:write with apps:read for listing",
		clients: (env: TestEnv) => ({
			writer: apiKeyClient(env, ["apps:write"]),
			reader: apiKeyClient(env, ["apps:read"]),
		}),
	},
])("$name covers the OS verb groups", async ({ clients }) => {
	const { writer, reader } = clients(await createEnv());
	const gadget = await seedGadget(writer);
	await expect(reader.workspaces.list({})).resolves.toMatchObject({
		items: [{ id: gadget.workspaceId }],
	});
	const { execution } = await writer.gadgets.run({
		...gadget,
		tediId: WORKSPACE_ID,
		capabilities: ["test:undeclared"],
	});
	expect(execution.status).toBe("denied");
	const blueprintId = await seedBlueprint(writer);
	await writer.blueprints.publish({ blueprintId });
	await writer.gadgets.archive(gadget);
	await expect(writer.gadgets.delete(gadget)).resolves.toEqual({
		deleted: true,
	});
});

describe("workspace icon", () => {
	const ICON = btoa(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#FF4500" d="M0 0h24v24H0z"/></svg>',
	);

	async function iconWorkspace() {
		const env = {
			...(await createEnv()),
			CF_ACCOUNT_ID: "account",
			CF_IMAGES_TOKEN: "token",
			CF_ACCOUNT_HASH: "hash",
		} as TestEnv;
		const author = userClient(env, ["os:author"]);
		const { workspace } = await author.workspaces.create({ name: "Ops" });
		const input = {
			workspaceId: workspace.id,
			contentType: "image/svg+xml" as const,
			fileData: ICON,
		};
		return { env, author, input };
	}

	function stubImages(beforeUploadResponse?: () => Promise<void>) {
		const storedIds = new Set<string>();
		let next = 0;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const method = init?.method ?? "GET";
				const url = String(input);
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
		return { fetchSpy, storedIds };
	}

	afterEach(() => vi.restoreAllMocks());

	it("lets an editor set, replace and remove an icon, cleaning up the old image", async () => {
		const { author, input } = await iconWorkspace();
		const { storedIds } = stubImages();
		const first = await author.workspaces.setIcon(input);
		expect(first.workspace.iconUrl).toBe(
			"https://imagedelivery.net/hash/00000000000000000000000000000000/public",
		);
		const second = await author.workspaces.setIcon(input);
		expect(second.workspace.iconUrl).toContain(
			"00000000000000000000000000000001",
		);
		expect([...storedIds]).toEqual([
			cfImages.extractImageId(second.workspace.iconUrl),
		]);
		const removed = await author.workspaces.removeIcon({
			workspaceId: input.workspaceId,
		});
		expect(removed.workspace.iconUrl).toBeNull();
		expect(storedIds.size).toBe(0);
	});

	it("deletes the newly uploaded image when the icon save rejects", async () => {
		const { author, input } = await iconWorkspace();
		const { storedIds } = stubImages();
		const saveError = new Error("icon save failed");
		vi.spyOn(workspaceQueries, "updateOsWorkspace").mockImplementationOnce(
			async () => {
				expect(storedIds.size).toBe(1);
				throw saveError;
			},
		);
		await expect(author.workspaces.setIcon(input)).rejects.toBe(saveError);
		expect(storedIds.size).toBe(0);
	});

	it("keeps only the winning image when two uploads replace the same icon", async () => {
		const { env, author, input } = await iconWorkspace();
		const bothUploaded = Promise.withResolvers<void>();
		let uploads = 0;
		const { storedIds } = stubImages(async () => {
			uploads += 1;
			if (uploads === 1) return; // Seed the icon both replacements will read.
			if (uploads === 3) bothUploaded.resolve();
			await bothUploaded.promise;
		});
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
		const current = await userClient(env, ["os:read"]).workspaces.get({
			workspaceId: input.workspaceId,
		});
		expect(current.workspace.iconUrl).toBe(winningUrl);
		expect([...storedIds]).toEqual([cfImages.extractImageId(winningUrl)]);
	});

	it("refuses readers and unsafe or mislabelled files without storing anything", async () => {
		const { env, input } = await iconWorkspace();
		const admin = userClient(env, workspacePermissions);
		const reader = userClient(env, ["os:read"]);
		const { fetchSpy } = stubImages();
		await expect(reader.workspaces.setIcon(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			reader.workspaces.removeIcon({ workspaceId: input.workspaceId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			admin.workspaces.setIcon({
				...input,
				fileData: btoa(
					'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
				),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			admin.workspaces.setIcon({ ...input, contentType: "image/png" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(fetchSpy).not.toHaveBeenCalled();
		await expect(
			admin.workspaces.get({ workspaceId: input.workspaceId }),
		).resolves.toMatchObject({ workspace: { iconUrl: null } });
	});
});

it("requires a verified machine agent for detached output archiving", async () => {
	const env = await createEnv();
	const input = {
		workItemId: WORKSPACE_ID,
		attemptId: WORKSPACE_ID,
		executionIds: [WORKSPACE_ID],
	};
	for (const client of [
		userClient(env, workspacePermissions),
		apiKeyClient(env, ["mcp:apps.admin"]),
	]) {
		await expect(
			client.executions.archiveDetachedOutputs(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	}
});
