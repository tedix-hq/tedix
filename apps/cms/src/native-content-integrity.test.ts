import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDialect } from "emdash/db/sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { PUT as setMenuItems } from "../templates/tedix/node_modules/emdash/dist/astro/routes/api/menus/_name_/items.mjs";
import { importEmDashInternal } from "./emdash-internals";
vi.mock("virtual:emdash/build", () => ({ devServer: false }));
vi.mock("virtual:emdash/config", () => ({ default: {} }));
vi.mock("virtual:emdash/seed", () => {
	const headline = {
		slug: "headline",
		label: "Headline",
		type: "string",
		required: true,
	};
	return {
		seed: {
			version: "1",
			settings: {},
			blockTypes: [
				{
					slug: "hero",
					label: "Hero",
					currentVersion: 2,
					versions: [
						{ version: 1, fields: [headline] },
						{
							version: 2,
							fields: [
								headline,
								{ slug: "subtitle", label: "Subtitle", type: "string" },
							],
						},
					],
				},
			],
			collections: [
				{
					slug: "pages",
					label: "Pages",
					supports: ["drafts", "revisions"],
					fields: [
						{ slug: "title", label: "Title", type: "string" },
						{
							slug: "content",
							label: "Content",
							type: "blocks",
							validation: { allowedTypes: ["hero"] },
						},
					],
				},
			],
		},
		userSeed: null,
	};
});

const EmDashRuntime = await importEmDashInternal("EmDashRuntime");
const menus = await importEmDashInternal("menus_exports");
let runtime: InstanceType<typeof EmDashRuntime>;
let directory: string;
let counter = 0;
const block = {
	_type: "hero",
	_version: 2,
	_key: "hero",
	headline: "Live",
};
const invalidHeadline = [{ ...block, headline: 123 }];

async function createPage() {
	const result = await runtime.handleContentCreate("pages", {
		slug: "home",
		data: { title: "Live", content: [block] },
	});
	expect(result.success, JSON.stringify(result)).toBe(true);
	return result.data;
}
async function draft() {
	const { item, _rev } = await createPage();
	return editDraft(item.id, _rev);
}
async function editDraft(id: string, revision: string) {
	const edited = await runtime.handleContentUpdate("pages", id, {
		data: { title: "Draft title" },
		_rev: revision,
	});
	expect(edited.success, JSON.stringify(edited)).toBe(true);
	return edited.data;
}
async function page(id: string) {
	return runtime.db
		.selectFrom("ec_pages")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
}
async function corrupt(revisionId: string, content: unknown) {
	await runtime.db
		.updateTable("revisions")
		.set({ data: JSON.stringify({ title: "Historical", content }) })
		.where("id", "=", revisionId)
		.returning("id")
		.executeTakeFirstOrThrow();
}
async function menuRequest(items: unknown[], role = 50, locale = "en") {
	const invalidations: unknown[] = [];
	const response = await setMenuItems({
		params: { name: "primary" },
		request: new Request(
			`https://acme.cms.tedix.dev/_emdash/api/menus/primary/items?locale=${locale}`,
			{
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					"X-EmDash-Request": "1",
				},
				body: JSON.stringify({ items }),
			},
		),
		locals: { emdash: runtime, user: { id: "editor", role } },
		cache: {
			enabled: true,
			invalidate: async (options: unknown) => {
				invalidations.push(options);
			},
		},
	} as unknown as Parameters<typeof setMenuItems>[0]);
	return { response, invalidations };
}
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "tedix-native-integrity-"));
	const url = `file:${join(directory, "site.db")}`;
	runtime = await EmDashRuntime.create({
		config: {
			database: {
				entrypoint: `integrity-${++counter}`,
				config: { url },
				type: "sqlite",
			},
		},
		plugins: [],
		createDialect: () => createDialect({ url }),
		createStorage: null,
		sandboxEnabled: false,
		sandboxedPluginEntries: [],
		createSandboxRunner: null,
	});
});
afterEach(async () => {
	await runtime?.stopCron();
	await runtime?.db.destroy();
	if (directory) await rm(directory, { recursive: true, force: true });
});
describe("native stored block integrity", () => {
	it.each([
		{ defect: "invalid field value", content: invalidHeadline },
		{ defect: "empty block key", content: [{ ...block, _key: "" }] },
		{ defect: "duplicate block keys", content: [block, block] },
		{ defect: "unknown block version", content: [{ ...block, _version: 999 }] },
	])(
		"rejects a restore with $defect without changing the page",
		async ({ content }) => {
			const { item } = await draft();
			await corrupt(item.draftRevisionId, content);
			const baseline = await page(item.id);
			const result = await runtime.handleRevisionRestore(
				item.draftRevisionId,
				"editor",
			);
			expect(result.success).toBe(false);
			expect(await page(item.id)).toEqual(baseline);
		},
	);

	it("rejects corrupt publication even without policy plugins", async () => {
		const {
			item: { id },
			_rev,
		} = await createPage();
		const published = await runtime.handleContentPublish("pages", id, { _rev });
		expect(published.success, JSON.stringify(published)).toBe(true);
		const read = await runtime.handleContentGet("pages", id);
		const edited = await editDraft(id, read.data._rev);
		await corrupt(edited.item.draftRevisionId, invalidHeadline);
		const baseline = await page(id);
		expect(
			await runtime.handleContentPublish("pages", id, { _rev: edited._rev }),
		).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
		expect(await page(id)).toEqual(baseline);
	});

	it("retains supported historical block versions through restore and publication", async () => {
		const { item } = await draft();
		await corrupt(item.draftRevisionId, [{ ...block, _version: 1 }]);
		const restored = await runtime.handleRevisionRestore(
			item.draftRevisionId,
			"editor",
		);
		expect(restored.success, JSON.stringify(restored)).toBe(true);
		expect(restored.data.item.data.content[0]._version).toBe(1);
		const result = await runtime.handleContentPublish("pages", item.id, {
			_rev: restored.data._rev,
		});
		expect(result.success, JSON.stringify(result)).toBe(true);
		expect(result.data.item.data.content[0]._version).toBe(1);
	});
});

const customItem = (label: string, customUrl: string) => ({
	type: "custom",
	label,
	customUrl,
});

async function createMenu(locale: string) {
	const result = await menus.handleMenuCreate(runtime.db, {
		name: "primary",
		label: "Primary",
		locale,
	});
	expect(result.success, JSON.stringify(result)).toBe(true);
}

async function menuItems(locale: string) {
	const result = await menus.handleMenuGet(runtime.db, "primary", { locale });
	return result.data.items;
}

describe("native atomic menu REST replacement", () => {
	beforeEach(async () => {
		await createMenu("en");
		const { response } = await menuRequest([customItem("English", "/en")]);
		expect(response.status).toBe(200);
	});

	it("writes ordered nested items only in the selected locale and invalidates the menu", async () => {
		const english = await menuItems("en");
		await createMenu("de");
		const { response, invalidations } = await menuRequest(
			[
				customItem("Parent", "/de"),
				{ ...customItem("Child", "/de/child"), parentIndex: 0 },
			],
			50,
			"de",
		);
		expect(response.status).toBe(200);
		const german = await menuItems("de");
		expect(german).toMatchObject([
			{ label: "Parent", id: expect.any(String) },
			{ label: "Child", parentId: german[0]?.id },
		]);
		expect(await menuItems("en")).toEqual(english);
		expect(invalidations).toEqual([{ tags: ["emdash:menu:primary"] }]);
	});

	it.each([
		{ reason: "insufficient permissions", items: [], role: 10, status: 403 },
		{
			reason: "an invalid parent",
			items: [{ ...customItem("Bad", "/bad"), parentIndex: 0 }],
			role: 50,
			status: 400,
		},
		{
			reason: "an unsafe URL",
			items: [customItem("Unsafe", "javascript:alert(1)")],
			role: 50,
			status: 400,
		},
	])(
		"preserves navigation when replacement is rejected for $reason",
		async ({ items, role, status }) => {
			const baseline = await menuItems("en");
			const { response, invalidations } = await menuRequest(items, role);
			expect(response.status).toBe(status);
			expect(await menuItems("en")).toEqual(baseline);
			expect(invalidations).toEqual([]);
		},
	);
});
