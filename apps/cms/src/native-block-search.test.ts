import { readFileSync } from "node:fs";
import type { PluginContext } from "emdash/plugin";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import pageSearch, {
	armSearchBackfill,
	backfillSearch,
	runSearchBackfill,
	projectPageSearchText,
} from "../templates/tedix/src/plugins/tedix-page-search/index";

const mocks = vi.hoisted(() => ({
	aiRoute: vi.fn(),
	getCollectionWithFields: vi.fn(),
	createField: vi.fn(),
	updateField: vi.fn(),
	listBlockTypes: vi.fn(),
	findMany: vi.fn(),
	update: vi.fn(),
	findById: vi.fn(),
	revision: vi.fn(),
	getSearchConfig: vi.fn(),
	rebuildIndex: vi.fn(),
	enableSearch: vi.fn(),
	getSearchableFields: vi.fn(),
}));
vi.mock("emdash", () => ({
	SchemaRegistry: class {
		getCollectionWithFields = mocks.getCollectionWithFields;
		createField = mocks.createField;
		updateField = mocks.updateField;
	},
	BlockTypeRegistry: class {
		listBlockTypes = mocks.listBlockTypes;
	},
	ContentRepository: class {
		findMany = mocks.findMany;
		update = mocks.update;
		findById = mocks.findById;
	},
	RevisionRepository: class {
		findById = mocks.revision;
	},
	FTSManager: class {
		getSearchConfig = mocks.getSearchConfig;
		rebuildIndex = mocks.rebuildIndex;
		enableSearch = mocks.enableSearch;
		getSearchableFields = mocks.getSearchableFields;
	},
}));
vi.mock("../templates/tedix/node_modules/emdash/dist/runtime.mjs", () => ({
	getDb: async () => ({}),
}));
vi.mock(
	"../templates/tedix/node_modules/emdash/dist/astro/middleware.mjs",
	() => ({
		withEmDashRuntime: async (run: (runtime: unknown) => Promise<void>) =>
			run({ handlePluginApiRoute: mocks.aiRoute }),
	}),
);
// Block schemas from the retired Tedix marketing starter, whose sites still run this plugin.
const schemas = JSON.parse(
	readFileSync(
		new URL("./native-block-search.fixture.json", import.meta.url),
		"utf8",
	),
) as Parameters<typeof projectPageSearchText>[1];
const settings = vi.fn();
const stateKey = "state:backfill-search";
const stateStore = new Map<string, { value: unknown; revision: string }>();
let revision = 0;
const tasks = new Set<string>();
const kv = {
	getVersioned: vi.fn(async (key: string) =>
		structuredClone(stateStore.get(key) ?? null),
	),
	compareAndSet: vi.fn(
		async (key: string, expected: string | null, value: unknown) => {
			if ((stateStore.get(key)?.revision ?? null) !== expected)
				return { applied: false };
			stateStore.set(key, {
				value: structuredClone(value),
				revision: String(++revision),
			});
			return { applied: true, revision: String(revision) };
		},
	),
};
const cron = {
	schedule: vi.fn(async (name: string) => {
		tasks.add(name);
	}),
	cancel: vi.fn(async (name: string) => {
		tasks.delete(name);
	}),
	list: vi.fn(async () => [...tasks].map((name) => ({ name }))),
};
const ctx = {
	settings: { get: settings },
	kv,
	cron,
	log: { error: vi.fn() },
} as unknown as PluginContext;
const tick = () =>
	pageSearch.hooks.cron.handler(
		{
			name: "backfill-search",
			scheduledAt: "2026-01-01T00:00:00Z",
		},
		ctx,
	);
const progress = () => stateStore.get(stateKey)?.value;

const save = (
	event: Parameters<
		(typeof pageSearch.hooks)["content:beforeSave"]["handler"]
	>[0],
) => pageSearch.hooks["content:beforeSave"].handler(event, ctx);
const collection = {
	slug: "pages",
	supports: ["search"],
	fields: [{ slug: "content", type: "blocks" }],
};
const block = (copy: string) => [
	{ _type: "marketing_hero", _version: 2, headline: copy },
];
beforeEach(() => {
	vi.resetAllMocks();
	stateStore.clear();
	tasks.clear();
	mocks.aiRoute.mockImplementation(
		async (_plugin, method, path, request: Request) => {
			if (path === "/config")
				return { success: true, data: { collections: ["posts"] } };
			if (method === "GET") return { success: true, data: null };
			const input = (await request.clone().json()) as { collections: string[] };
			return {
				success: true,
				data: { jobId: "new-job", done: false, collections: input.collections },
			};
		},
	);
	mocks.getCollectionWithFields.mockResolvedValue(collection);
	mocks.listBlockTypes.mockResolvedValue(schemas);
	mocks.findMany.mockResolvedValue({ items: [], nextCursor: null });
	mocks.getSearchConfig.mockResolvedValue({
		enabled: true,
		weights: { title: 5 },
		tokenize: "unicode61",
	});
	mocks.getSearchableFields.mockResolvedValue(["title", "search_text"]);
});

describe("tedix-page-search native block projection", () => {
	it("replaces stale search text with visible legacy block copy on save", async () => {
		const content = [
			{
				_type: "marketing_hero",
				_version: 1,
				headline: "  Agents you can hold accountable. ",
				primary_cta_url: "https://tedix.dev/contact",
			},
			{
				_type: "marketing_prose",
				_version: 1,
				body: [
					{
						_type: "block",
						children: [
							{ _type: "span", text: "One  price" },
							{ _type: "span", text: "less\n change." },
						],
						markDefs: [{ _type: "link", href: "https://example.com/internal" }],
					},
				],
			},
			{
				_type: "marketing_faq",
				_version: 1,
				items: [
					{
						question: "Who approves?",
						answer: "A reviewer.",
						secret: "private",
					},
				],
			},
		];
		expect(
			await save({
				collection: "pages",
				content: { content, search_text: "stale" },
				isNew: false,
			}),
		).toEqual({
			content,
			search_text:
				"Agents you can hold accountable.\nOne priceless change.\nWho approves?\nA reviewer.",
		});
	});

	it("indexes native image descriptions without media or tool metadata", () => {
		const nativeContent = [
			{
				_type: "marketing_hero",
				_version: 2,
				headline: "A visible headline",
				image: {
					id: "private-media-id",
					provider: "local",
					filename: "private-image.jpg",
					blurhash: "private-blurhash",
					meta: { storageKey: "private-storage-key" },
					alt: "A useful image description",
					caption: "A useful caption",
					completionEvidence: { toolName: "media_to_field_value" },
				},
			},
			{
				_type: "marketing_logo_strip",
				_version: 2,
				items: [
					{
						image: {
							id: "",
							provider: "external",
							src: "https://example.com/logo.svg",
							alt: "Partner logo",
						},
						href: "https://example.com",
					},
				],
			},
			{
				_type: "marketing_testimonials",
				_version: 2,
				items: [
					{
						avatar: { id: "avatar-id", alt: "Author portrait" },
						quote: "A visible testimonial",
					},
				],
			},
		];

		expect(projectPageSearchText(nativeContent, schemas)).toBe(
			"A visible headline\nA useful image description\nA useful caption\nPartner logo\nA visible testimonial\nAuthor portrait",
		);
	});

	it("leaves unrelated fields and collections untouched and clears removed blocks", async () => {
		expect(
			await save({
				collection: "pages",
				content: { title: "Updated" },
				isNew: false,
			}),
		).toBeUndefined();
		expect(
			await save({
				collection: "posts",
				content: { content: block("Post") },
				isNew: false,
			}),
		).toBeUndefined();
		expect(
			await save({
				collection: "pages",
				content: { content: [] },
				isNew: false,
			}),
		).toEqual({ content: [], search_text: "" });
	});

	it("rejects malformed pages.content instead of keeping a stale index", async () => {
		expect(pageSearch.hooks["content:beforeSave"].errorPolicy).toBe("abort");
		await expect(
			save({
				collection: "pages",
				content: { content: null },
				isNew: false,
			}),
		).rejects.toThrow("pages.content must be an array");
		await expect(
			save({
				collection: "pages",
				content: { search_text: "manual edit" },
				isNew: false,
			}),
		).rejects.toThrow("pages.search_text is derived from native blocks");
	});
	it("uses declared types, not field names, and exact stored versions", () => {
		const custom = [
			{
				slug: "custom",
				versions: [
					{
						version: 1,
						fields: [
							{ slug: "href", type: "text" as const },
							{ slug: "destination", type: "url" as const },
						],
					},
					{ version: 2, fields: [{ slug: "newCopy", type: "text" as const }] },
				],
			},
		];
		expect(
			projectPageSearchText(
				[
					{
						_type: "custom",
						_version: 1,
						href: "Visible label",
						destination: "secret",
						newCopy: "wrong version",
						arbitrary: "private",
					},
				],
				custom,
			),
		).toBe("Visible label");
		expect(() =>
			projectPageSearchText([{ _type: "custom", _version: 3 }], custom),
		).toThrow("schema version");
	});
	it("configures other collections and discovers all native block fields", async () => {
		settings.mockResolvedValue("services");
		mocks.getCollectionWithFields.mockResolvedValue({
			...collection,
			slug: "services",
			fields: [
				{ slug: "sections", type: "blocks" },
				{ slug: "footer", type: "blocks" },
			],
		});
		mocks.findById.mockResolvedValue({
			data: { footer: block("Live footer") },
			draftRevisionId: "pending",
		});
		mocks.revision.mockResolvedValue({
			data: { footer: block("Draft footer") },
		});
		expect(
			await save({
				collection: "services",
				id: "entry",
				isNew: false,
				content: { sections: block("New copy") },
			}),
		).toEqual({
			sections: block("New copy"),
			search_text: "New copy\nDraft footer",
		});
	});
});

describe("native search provisioning and published backfill", () => {
	it("backfills only stale published projections across locales and preserves index settings", async () => {
		const entry = {
			id: "translated",
			data: { content: block("Published German copy") },
			version: 7,
			updatedAt: "timestamp",
			locale: "de",
			draftRevisionId: "pending",
		};
		mocks.findMany.mockResolvedValue({
			items: [
				entry,
				{
					id: "current",
					data: { content: block("Same"), search_text: "Same" },
				},
			],
			nextCursor: null,
		});
		await backfillSearch(ctx, { collection: "pages" });
		expect(mocks.createField).toHaveBeenCalledWith(
			"pages",
			expect.objectContaining({
				slug: "search_text",
				type: "text",
				searchable: true,
			}),
		);
		expect(mocks.findMany).toHaveBeenCalledWith(
			"pages",
			expect.objectContaining({
				where: { status: "published" },
				orderBy: { field: "createdAt", direction: "asc" },
			}),
		);
		expect(mocks.findMany.mock.lastCall?.[1]).not.toHaveProperty("locale");
		expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
			"pages",
			"translated",
			{ data: { search_text: "Published German copy" } },
			{ version: 7, updatedAt: "timestamp" },
		);
		expect(mocks.rebuildIndex).toHaveBeenCalledWith(
			"pages",
			["title", "search_text"],
			{ title: 5 },
			"unicode61",
		);
	});
	it("enables an absent index and repairs an existing field definition", async () => {
		mocks.getCollectionWithFields.mockResolvedValue({
			...collection,
			fields: [
				...collection.fields,
				{ slug: "search_text", type: "text", searchable: false },
			],
		});
		mocks.getSearchConfig.mockResolvedValue(null);
		await backfillSearch(ctx, { collection: "pages" });
		expect(mocks.updateField).toHaveBeenCalledWith("pages", "search_text", {
			searchable: true,
			widget: "derived-search-text",
		});
		expect(mocks.enableSearch).toHaveBeenCalledWith("pages");
	});
	it("rejects unconfigured collections and incompatible fields before content writes", async () => {
		await expect(
			backfillSearch(ctx, { collection: "private" }),
		).rejects.toThrow("not configured");
		mocks.getCollectionWithFields.mockResolvedValue({
			...collection,
			fields: [...collection.fields, { slug: "search_text", type: "json" }],
		});
		await expect(backfillSearch(ctx, { collection: "pages" })).rejects.toThrow(
			"derived text",
		);
		expect(mocks.findMany).not.toHaveBeenCalled();
	});
});

describe("automatic native search cron", () => {
	it("arms on install without postponing the task on activation", async () => {
		const event = { pluginId: "tedix-page-search", version: "0.1.0" };
		await pageSearch.hooks["plugin:install"].handler(event, ctx);
		expect(tasks.has("backfill-search")).toBe(true);
		await pageSearch.hooks["plugin:activate"].handler(event, ctx);
		expect(cron.schedule).toHaveBeenCalledTimes(1);
		expect(pageSearch).not.toHaveProperty("routes");
	});

	it("resumes bounded pages and reindexes AI only after all configured collections finish", async () => {
		settings.mockResolvedValue("services, pages, services");
		mocks.getCollectionWithFields.mockImplementation(async (slug) => ({
			...collection,
			slug,
		}));
		mocks.findMany.mockResolvedValueOnce({
			items: [],
			nextCursor: "second-page",
		});
		await tick();
		expect(mocks.rebuildIndex).not.toHaveBeenCalled();
		await tick();
		expect(mocks.aiRoute).not.toHaveBeenCalled();
		expect(mocks.findMany).toHaveBeenLastCalledWith(
			"pages",
			expect.objectContaining({ cursor: "second-page", limit: 50 }),
		);
		await tick();
		expect(mocks.findMany.mock.calls.map(([slug]) => slug)).toEqual([
			"pages",
			"pages",
			"services",
		]);
		const post = mocks.aiRoute.mock.calls.find((args) => args[1] === "POST");
		expect(post?.slice(0, 3)).toEqual(["ai-search", "POST", "/reindex"]);
		expect(await (post?.[3] as Request).json()).toEqual({
			collections: ["posts", "pages", "services"],
			onlyMissing: false,
		});
		await armSearchBackfill(ctx);
		expect(tasks.size).toBe(0);
	});

	it("retains the successful cursor on conflict and reads fresh revisions on the next tick", async () => {
		mocks.findMany.mockResolvedValueOnce({
			items: [],
			nextCursor: "checkpoint",
		});
		await tick();
		mocks.findMany.mockResolvedValueOnce({
			items: [
				{
					id: "raced",
					data: { content: block("Before") },
					version: 1,
					updatedAt: "before",
				},
			],
			nextCursor: null,
		});
		mocks.update.mockRejectedValueOnce(new Error("revision conflict"));
		await tick();
		expect(mocks.rebuildIndex).not.toHaveBeenCalled();
		expect(cron.cancel).not.toHaveBeenCalled();
		mocks.findMany.mockResolvedValueOnce({
			items: [
				{
					id: "raced",
					data: { content: block("After") },
					version: 2,
					updatedAt: "after",
					draftRevisionId: "pending",
				},
			],
			nextCursor: null,
		});
		await tick();
		expect(mocks.update).toHaveBeenLastCalledWith(
			"pages",
			"raced",
			{ data: { search_text: "After" } },
			{ version: 2, updatedAt: "after" },
		);
		expect(mocks.findMany).toHaveBeenLastCalledWith(
			"pages",
			expect.objectContaining({ cursor: "checkpoint" }),
		);
	});

	it("re-arms a completed backfill on render after a schema change", async () => {
		await tick();
		expect(tasks.size).toBe(0);
		mocks.listBlockTypes.mockResolvedValue([
			...schemas,
			{ slug: "new", versions: [{ version: 1, fields: [] }] },
		]);
		await pageSearch.hooks["page:metadata"].handler({} as never, ctx);
		expect(tasks.has("backfill-search")).toBe(true);
		// Further renders in the same interval skip the schema read.
		const reads = mocks.listBlockTypes.mock.calls.length;
		await pageSearch.hooks["page:metadata"].handler({} as never, ctx);
		expect(mocks.listBlockTypes.mock.calls.length).toBe(reads);
	});

	it("keeps retrying when native AI reindex is busy or unavailable", async () => {
		mocks.aiRoute.mockResolvedValueOnce({
			success: true,
			data: { jobId: "running", done: false },
		});
		await tick();
		expect(cron.cancel).not.toHaveBeenCalled();
		mocks.aiRoute.mockResolvedValueOnce({ success: false });
		await tick();
		expect(cron.cancel).not.toHaveBeenCalled();
		await tick();
		expect(progress()).toMatchObject({ done: true });
		expect(mocks.findMany).toHaveBeenCalledTimes(1);
		expect(mocks.rebuildIndex).toHaveBeenCalledTimes(1);
	});

	it("does not overwrite progress after the configuration changed during a batch", async () => {
		await armSearchBackfill(ctx);
		mocks.findMany.mockImplementationOnce(async () => {
			settings.mockResolvedValue("services");
			await armSearchBackfill(ctx);
			return { items: [], nextCursor: "obsolete" };
		});
		await runSearchBackfill(ctx);
		expect(progress()).toMatchObject({
			collections: ["services"],
			collectionIndex: 0,
		});
		expect(progress()).not.toHaveProperty("cursor");
		expect(cron.cancel).not.toHaveBeenCalled();
	});

	it("respects an empty site selection on save and during backfill", async () => {
		settings.mockResolvedValue("");
		await expect(
			save({
				collection: "pages",
				isNew: false,
				content: { content: block("Hello") },
			}),
		).resolves.toBeUndefined();
		await tick();
		expect(mocks.findMany).not.toHaveBeenCalled();
		expect(mocks.aiRoute).not.toHaveBeenCalled();
		expect(cron.cancel).toHaveBeenCalledWith("backfill-search");
	});
});
