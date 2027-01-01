import {
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema-pg/tables/os-apps";
import { saveNewOutput } from "../../services/workspace-output-revisions";
import { confirmWorkspaceFileResource } from "../../services/workspace-resource-storage";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { eq } from "drizzle-orm";
import { clients } from "./__tests__/os-workspaces-clients";

async function seedOutputWithoutEditor(
	db: ReturnType<typeof createDbQueryClient>,
	workspaceId: string,
	kind: "document" | "sheet",
	accessEnvelope: string | null = JSON.stringify({ version: 1, sources: [] }),
) {
	const outputId = crypto.randomUUID();
	const revisionId = crypto.randomUUID();
	const content =
		kind === "document"
			? { kind, blocks: [] }
			: { kind, columns: ["Notes"], rows: [["Private note"]] };
	const creator = {
		organizationId: "org-1",
		createdByKind: "user",
		createdById: "user-1",
	} as const;
	await saveNewOutput(
		db,
		{
			...creator,
			id: outputId,
			workspaceId,
			kind,
			title: "Keep",
			currentRevisionId: revisionId,
		},
		{
			...creator,
			id: revisionId,
			outputId,
			revision: 1,
			content: JSON.stringify(content),
			accessEnvelope,
		},
	);
	return outputId;
}

async function boundEditorId(
	c: Awaited<ReturnType<typeof clients>>,
	workspaceId: string,
	outputId: string,
) {
	const resources = await c.org1.resources.list({ workspaceId });
	const binding = resources.items.find(
		(item) =>
			item.resourceType === "output" && item.providerResourceId === outputId,
	);
	return (binding?.metadata as { gadgetId?: string } | undefined)?.gadgetId;
}

describe("workspace editor blueprints", () => {
	it.each(["document", "sheet", "presentation"] as const)(
		"creates a reusable %s blueprint with its own output",
		async (kind) => {
			const c = await clients();
			const { workspace } = await c.org1.workspaces.create({ name: "Office" });
			const made = await c.org1.outputs.create({
				workspaceId: workspace.id,
				kind,
				title: "Original",
			});
			const templates = await c.org1.blueprints.list({});
			const second = await c.org1.outputs.create({
				workspaceId: workspace.id,
				kind,
				title: "Second file",
			});
			const secondEditor = await boundEditorId(
				c,
				workspace.id,
				second.output.id,
			);
			if (!secondEditor) throw new Error("Second file has no editor");
			expect(secondEditor).not.toBe(
				await boundEditorId(c, workspace.id, made.output.id),
			);
			await expect(
				c.org1.gadgets.get({
					workspaceId: workspace.id,
					gadgetId: secondEditor,
				}),
			).resolves.toMatchObject({ gadget: { status: "active" } });
			const clone = await c.org1.blueprints.instantiate({
				blueprintId: templates.items[0]!.id,
				workspaceName: "Independent",
			});
			const clonedOutput = clone.resources.find(
				(r) => r.resourceType === "output",
			)!;
			expect(clonedOutput.providerResourceId).not.toBe(made.output.id);
			const reopened = await c.org1.gadgets.installOutputEditor({
				workspaceId: clone.workspace.id,
				outputId: clonedOutput.providerResourceId,
				kind,
			});
			expect(reopened.gadget.id).toBe(clone.gadgets[0]!.gadget.id);
			const apps = await c.org1.gadgets.list({
				workspaceId: clone.workspace.id,
				excludeOutputEditors: true,
			});
			expect(apps.items.map((app) => app.id)).toEqual([reopened.gadget.id]);
		},
	);

	it("lists renamed files and their copies without counting the backing editors as apps", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Office" });
		const workspaceId = workspace.id;
		const titles = ["Juniper plan", "Juniper inventory", "Juniper briefing"];
		for (const [index, kind] of (
			["document", "sheet", "presentation"] as const
		).entries()) {
			const { output } = await c.org1.outputs.create({
				workspaceId,
				kind,
				title: "Untitled",
			});
			await c.org1.outputs.rename({
				outputId: output.id,
				title: titles[index]!,
			});
			const gadgetId = await boundEditorId(c, workspaceId, output.id);
			if (!gadgetId) throw new Error("editor not attached");
			await expect(
				c.org1.gadgets.get({ workspaceId, gadgetId }),
			).resolves.toMatchObject({
				gadget: { id: gadgetId },
			});
			if (kind === "document" || kind === "presentation") {
				const { output: copy } = await c.org1.outputs.duplicate({
					outputId: output.id,
				});
				const copyEditorId = await boundEditorId(c, workspaceId, copy.id);
				if (!copyEditorId) throw new Error("copy editor not attached");
				expect(copyEditorId).not.toBe(gadgetId);
			}
		}
		const { gadget } = await c.org1.gadgets.create({
			workspaceId,
			name: "Team dashboard",
		});
		const files = await c.org1.outputs.library({
			workspaceId,
			status: "active",
		});
		expect(files.items.map(({ output }) => output.title).sort()).toEqual(
			[...titles, "Juniper plan copy", "Juniper briefing copy"].sort(),
		);
		const apps = await c.org1.gadgets.list({
			workspaceId,
			status: "active",
			excludeOutputEditors: true,
			limit: 1,
		});
		expect(apps).toMatchObject({
			items: [{ id: gadget.id }],
			truncated: false,
		});
	});

	it("upgrades the pinned editor with CAS and retains the document identity and history", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Docs" });
		const made = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Keep",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Keep this paragraph" }],
			},
		});
		const input = {
			workspaceId: workspace.id,
			outputId: made.output.id,
			kind: "document" as const,
		};
		const installed = await c.org1.gadgets.installOutputEditor(input);
		const db = c.env.db;
		await db
			.update(osGadgets)
			.set({ sourceBlueprintRevisionId: null })
			.where(eq(osGadgets.id, installed.gadget.id));
		const upgrade = {
			...input,
			upgradeFromRevisionId: installed.gadget.currentRevisionId!,
		};
		const upgraded = await c.org1.gadgets.installOutputEditor(upgrade);
		expect(upgraded.gadget.id).toBe(installed.gadget.id);
		expect(upgraded.gadget.currentRevisionId).not.toBe(
			upgrade.upgradeFromRevisionId,
		);
		expect(
			(await c.org1.gadgets.installOutputEditor(upgrade)).gadget
				.currentRevisionId,
		).toBe(upgraded.gadget.currentRevisionId);
		await expect(
			c.org1.gadgets.installOutputEditor({
				...input,
				upgradeFromRevisionId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const output = await c.org1.outputs.get({ outputId: made.output.id });
		expect(output.currentRevision).toMatchObject({
			id: made.revision.id,
			content: made.revision.content,
		});
	});

	it("answers a file link and its editor link in one read", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Office" });
		const { output } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Budget",
			sheetTemplate: "yearly-budget",
		});
		const { gadget } = await c.org1.gadgets.installOutputEditor({
			workspaceId: workspace.id,
			outputId: output.id,
			kind: "sheet",
		});
		const app = { workspaceId: workspace.id, gadgetId: gadget.id };
		const page = { workspaceId: workspace.id, limit: 100 };
		const separate = {
			workspace: await c.org1.workspaces.get({ workspaceId: workspace.id }),
			gadgets: await c.org1.gadgets.list({ ...page, status: "active" }),
			outputs: await c.org1.outputs.list(page),
			resources: { truncated: false },
			output: await c.org1.outputs.get({ outputId: output.id }),
			gadget: await c.org1.gadgets.get(app),
			code: await c.org1.gadgets.getCode(app),
		};
		expect(separate.output.currentRevision?.content).toMatchObject({
			kind: "sheet",
			workbook: { activeSheetId: "summary" },
			rows: expect.arrayContaining([["Jan", 0, "No entry", ""]]),
		});
		for (const [itemType, itemId] of [
			["output", output.id],
			["gadget", gadget.id],
		] as const) {
			const reply = await c.org1.workspaces.openItem({
				...page,
				itemType,
				itemId,
			});
			expect(reply).toMatchObject(separate);
			expect(reply.opened?.capability.role).toBe(reply.access.role);
		}
	});

	it("answers a file link with the new editor when opening it brings one", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Office" });
		const { output } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Budget",
		});
		const { gadget } = await c.org1.gadgets.installOutputEditor({
			workspaceId: workspace.id,
			outputId: output.id,
			kind: "sheet",
		});
		const before = eq(osGadgetRevisions.id, gadget.currentRevisionId!);
		const [installed] = await c.env.db
			.select({ manifest: osGadgetRevisions.manifest })
			.from(osGadgetRevisions)
			.where(before);
		await c.env.db
			.update(osGadgetRevisions)
			.set({
				manifest: installed!.manifest.replace(
					/"blueprintVersion":\d+/,
					'"blueprintVersion":1',
				),
			})
			.where(before);
		await c.env.db
			.update(osGadgets)
			.set({ sourceBlueprintRevisionId: null })
			.where(eq(osGadgets.id, gadget.id));
		const reply = await c.org1.workspaces.openItem({
			workspaceId: workspace.id,
			limit: 100,
			itemType: "gadget",
			itemId: gadget.id,
		});
		const shown = reply.gadget?.currentRevision?.id;
		expect(shown).not.toBe(gadget.currentRevisionId);
		expect(reply.code?.code?.revisionId).toBe(shown);
	});

	it("rejects reopening a gadget retargeted to another slot without overwriting its custom revision", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Docs" });
		const made = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Original",
		});
		const input = {
			workspaceId: workspace.id,
			outputId: made.output.id,
			kind: "document" as const,
		};
		const installed = await c.org1.gadgets.installOutputEditor(input);
		const gadgetInput = {
			workspaceId: workspace.id,
			gadgetId: installed.gadget.id,
		};
		const current = await c.org1.gadgets.get(gadgetInput);
		const { code } = await c.org1.gadgets.getCode(gadgetInput);
		const revised = await c.org1.gadgets.revise({
			...gadgetInput,
			files: code!.files,
			manifest: {
				...current.currentRevision!.manifest,
				config: { version: 1, settings: { slot: "different" } },
			},
			expectedRevision: 1,
		});
		await expect(
			c.org1.gadgets.installOutputEditor({
				...input,
				upgradeFromRevisionId: revised.revision.id,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await c.org1.gadgets.get(gadgetInput)).currentRevision?.id).toBe(
			revised.revision.id,
		);
	});

	it("links an existing resource without losing its metadata or rebinding its output", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Docs" });
		const db = c.env.db;
		// An output from before attach-on-create: a resource, but no editor.
		const outputId = await seedOutputWithoutEditor(db, workspace.id, "sheet");
		await confirmWorkspaceFileResource(db, {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId: workspace.id,
			slot: "existing",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: outputId,
			name: "Keep",
			metadata: JSON.stringify({ custom: "retained" }),
			createdByKind: "user",
			createdById: "user-1",
		});
		const input = {
			workspaceId: workspace.id,
			outputId,
			kind: "sheet" as const,
		};
		await expect(
			c.org2.gadgets.installOutputEditor(input),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const installed = await c.org1.gadgets.installOutputEditor(input);
		const resources = await c.org1.resources.list({
			workspaceId: workspace.id,
		});
		expect(resources.items).toMatchObject([
			{
				slot: "existing",
				providerResourceId: outputId,
				metadata: { custom: "retained", gadgetId: installed.gadget.id },
			},
		]);
	});
});

describe("editor gadget attach on create", () => {
	it("uses one editor when two opens attach a file at the same time", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Office" });
		const outputId = await seedOutputWithoutEditor(
			c.env.db,
			workspace.id,
			"sheet",
		);
		const input = {
			workspaceId: workspace.id,
			outputId,
			kind: "sheet" as const,
		};
		const [first, second] = await Promise.all([
			c.org1.gadgets.installOutputEditor(input),
			c.org1.gadgets.installOutputEditor(input),
		]);
		expect(first.gadget.id).toBe(second.gadget.id);
		expect(await boundEditorId(c, workspace.id, outputId)).toBe(
			first.gadget.id,
		);
	});

	it("archives and restores the editor app together with its file", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Office" });
		const made = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Clip",
		});
		const gadgetId = await boundEditorId(c, workspace.id, made.output.id);
		if (!gadgetId) throw new Error("editor not attached");
		const status = async () =>
			(await c.org1.gadgets.get({ workspaceId: workspace.id, gadgetId })).gadget
				.status;
		await c.org1.outputs.archive({ outputId: made.output.id });
		expect(await status()).toBe("archived");
		await c.org1.outputs.restore({ outputId: made.output.id });
		expect(await status()).toBe("active");
	});

	it("attaches an editor when an output moves into another workspace", async () => {
		const c = await clients();
		const from = await c.org1.workspaces.create({ name: "From" });
		const made = await c.org1.outputs.create({
			workspaceId: from.workspace.id,
			kind: "sheet",
			title: "Loose",
		});
		const { workspace } = await c.org1.workspaces.create({ name: "Home" });
		await c.org1.outputs.move({
			outputId: made.output.id,
			workspaceId: workspace.id,
		});
		const gadgetId = await boundEditorId(c, workspace.id, made.output.id);
		if (!gadgetId) throw new Error("editor not attached after move");
		const { gadget } = await c.org1.gadgets.get({
			workspaceId: workspace.id,
			gadgetId,
		});
		expect(gadget.status).toBe("active");

		// The old workspace must not keep the editor as an app of its own, and
		// moving the file back brings that editor back.
		const listed = async (workspaceId: string) =>
			(await c.org1.gadgets.list({ workspaceId })).items
				.filter((app) => app.status === "active")
				.map((app) => app.id);
		expect(await listed(from.workspace.id)).toEqual([]);
		await c.org1.outputs.move({
			outputId: made.output.id,
			workspaceId: from.workspace.id,
		});
		expect(await listed(from.workspace.id)).toEqual([
			await boundEditorId(c, from.workspace.id, made.output.id),
		]);
		expect(await listed(workspace.id)).toEqual([]);
	});

	it("still moves an output whose source access cannot be checked, without forcing an editor", async () => {
		const c = await clients();
		const from = await c.org1.workspaces.create({ name: "From" });
		const to = await c.org1.workspaces.create({ name: "To" });
		const db = c.env.db;
		const outputId = await seedOutputWithoutEditor(
			db,
			from.workspace.id,
			"document",
			null,
		);
		const moved = await c.org1.outputs.move({
			outputId,
			workspaceId: to.workspace.id,
		});
		expect(moved).toMatchObject({ output: { workspaceId: to.workspace.id } });
		expect(
			(await c.org1.gadgets.list({ workspaceId: to.workspace.id })).items,
		).toHaveLength(0);
	});

	it("keeps per-output editors out of a saved blueprint and its limits", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Files" });
		for (let index = 0; index < 30; index++)
			await c.org1.outputs.create({
				workspaceId: workspace.id,
				kind: "document",
				title: `Private title ${index}`,
			});
		const saved = await c.org1.blueprints.saveWorkspace({
			workspaceId: workspace.id,
			name: "Empty kit",
		});
		expect(saved.revision.definition.gadgets).toEqual([]);
		expect(saved.revision.definition.requirements?.resources).toEqual([]);
		expect(JSON.stringify(saved.revision.definition)).not.toContain(
			"Private title",
		);
	});

	it("saves and reuses a workspace whose app reads the organization's goals", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Quarter" });
		const { gadget } = await c.org1.gadgets.create({
			workspaceId: workspace.id,
			name: "Quarter close",
		});
		await c.org1.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: {
				entry: "tedix:runtime/v1",
				config: { version: 1 },
				capabilities: [],
				resourceGrants: [
					{ slot: "organization_goals", operations: ["goals.read"] },
				],
			},
			files: {
				"server.js":
					"import { DurableObject } from 'cloudflare:workers'; export class App extends DurableObject {}",
				"client.js": "document.body.textContent = 'Quarter';",
			},
		});
		const saved = await c.org1.blueprints.saveWorkspace({
			workspaceId: workspace.id,
			name: "Quarter kit",
		});
		await c.org1.blueprints.publish({ blueprintId: saved.blueprint.id });
		const made = await c.org1.blueprints.instantiate({
			blueprintId: saved.blueprint.id,
			workspaceName: "Next quarter",
		});
		expect(made.workspace.name).toBe("Next quarter");
	});

	it("carries sheet columns to another organization and rows only for seeded slots", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Review" });
		const sheet = (
			title: string,
			columns: string[],
			rows: (string | null)[][],
		) =>
			c.org1.outputs.create({
				workspaceId: workspace.id,
				kind: "sheet",
				title,
				content: { kind: "sheet", columns, rows },
			});
		const cards = [
			["post-a", "Help request", ""],
			["post-b", "Help request", "decision-a"],
			[null, null, null],
		];
		await sheet("Cards", ["Card key", "Label", "Learned from"], cards);
		await sheet(
			"History",
			["Decision", "Card key"],
			[["decision-a", "post-a"]],
		);
		// A sheet built from another resource stays this workspace's data.
		const [source] = (
			await c.org1.resources.list({ workspaceId: workspace.id })
		).items;
		const db = c.env.db;
		const derivedOutputId = await seedOutputWithoutEditor(
			db,
			workspace.id,
			"sheet",
			JSON.stringify({
				version: 1,
				sources: [
					{
						workspaceResourceId: source!.id,
						workspaceId: workspace.id,
						providerId: source!.providerId,
						resourceType: source!.resourceType,
						providerResourceId: source!.providerResourceId,
						connectionScope: "tenant",
						requiredScopes: [],
						operations: ["outputs.read"],
					},
				],
			}),
		);
		await c.org1.gadgets.installOutputEditor({
			workspaceId: workspace.id,
			outputId: derivedOutputId,
			kind: "sheet",
		});
		const resources = (
			await c.org1.resources.list({ workspaceId: workspace.id })
		).items;
		const slotOf = (title: string) =>
			resources.find((resource) => resource.name === title)!.slot!;
		const { gadget } = await c.org1.gadgets.create({
			workspaceId: workspace.id,
			name: "Review app",
		});
		await c.org1.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: {
				entry: "tedix:runtime/v1",
				config: { version: 1 },
				capabilities: [],
				resourceGrants: resources.map(({ slot }) => ({
					slot: slot!,
					operations: ["outputs.read"],
				})),
			},
			files: {
				"server.js":
					"import { DurableObject } from 'cloudflare:workers'; export class App extends DurableObject {}",
				"client.js": "document.body.textContent = 'Review';",
			},
		});
		await expect(
			c.org1.blueprints.saveWorkspace({
				workspaceId: workspace.id,
				name: "Leaky kit",
				seedSheetSlots: [slotOf("Keep")],
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("private sources"),
		});
		const saved = await c.org1.blueprints.saveWorkspace({
			workspaceId: workspace.id,
			name: "Review kit",
			seedSheetSlots: [slotOf("Cards")],
		});
		expect(saved.revision.definition).toMatchObject({
			gadgets: [{ name: "Review app" }],
			requirements: { resources: [] },
		});
		expect(saved.revision.definition.requirements?.outputs).toContainEqual(
			expect.objectContaining({
				gadget: "Review app",
				kind: "sheet",
				title: "Cards",
				slot: slotOf("Cards"),
			}),
		);
		await c.org1.blueprints.publish({ blueprintId: saved.blueprint.id });
		const { export: envelope } = await c.org1.blueprints.export({
			blueprintId: saved.blueprint.id,
		});
		const imported = await c.org2.blueprints.import({ export: envelope });
		await c.org2.blueprints.publish({ blueprintId: imported.blueprint.id });
		const made = await c.org2.blueprints.instantiate({
			blueprintId: imported.blueprint.id,
			workspaceName: "Review copy",
		});
		const copied = async (title: string) => {
			const resource = made.resources.find(
				({ slot }) => slot === slotOf(title),
			);
			const output = await c.org2.outputs.get({
				outputId: resource!.providerResourceId,
			});
			return output.currentRevision.content;
		};
		expect(await copied("Cards")).toMatchObject({
			columns: ["Card key", "Label", "Learned from"],
			rows: cards.slice(0, 2),
		});
		expect(await copied("History")).toMatchObject({
			columns: ["Decision", "Card key"],
			rows: [],
		});
		expect(await copied("Keep")).toMatchObject({ rows: [] });
	});
});
