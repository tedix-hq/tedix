import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CmsEditorDraftSchema } from "@tedix/api-contract/schemas/cms-editor-proposals";
import type { NativeEditorRouteContext as RouteContext } from "../../templates/tedix/src/plugins/tedix-editor-actions/index";
import plugin, {
	proposeTextAction,
	seoPanel,
} from "../../templates/tedix/src/plugins/tedix-editor-actions/index";
import { editorActionsMetadata } from "../../templates/tedix/src/plugins/tedix-editor-actions/metadata";
import { callEditorPlatformRpc } from "../../templates/tedix/src/lib/platform-rpc";
// Exercise the installed native host without importing vendor TypeScript into the CMS type-check scope.
const { validateEditorDraftRequest, validateEditorDraftPatch } = await import(
	new URL(
		"../../templates/tedix/node_modules/emdash/src/plugins/editor-draft.ts",
		import.meta.url,
	).href
);

const { adaptSandboxEntry } = await import(
	new URL(
		"../../templates/tedix/node_modules/emdash/src/plugins/adapt-sandbox-entry.ts",
		import.meta.url,
	).href
);
const { generatePluginsModule } = await import(
	new URL(
		"../../templates/tedix/node_modules/emdash/src/astro/integration/virtual-modules.ts",
		import.meta.url,
	).href
);
// The installed compiled context contains its media dependencies; its packed
// source counterpart imports development-only packages absent from consumers.
const nativeDist = resolve(
	dirname(
		createRequire(
			new URL(
				"../../templates/tedix/src/plugins/tedix-editor-actions/index.ts",
				import.meta.url,
			),
		).resolve("emdash/astro"),
	),
	"..",
);
const contextChunk = readdirSync(nativeDist).find(
	(file) => file.startsWith("context-") && file.endsWith(".mjs"),
);
if (!contextChunk) throw new Error("Installed native context chunk not found");
const contextPath = resolve(nativeDist, contextChunk);
const httpExport = readFileSync(contextPath, "utf8").match(
	/createHttpAccess as ([A-Za-z_$][\w$]*)/,
);
if (!httpExport)
	throw new Error("Installed native HTTP boundary export not found");
const createHttpAccess = (await import(pathToFileURL(contextPath).href))[
	httpExport[1]!
];

function registerThroughNativeModule() {
	const generated = generatePluginsModule([
		{ ...editorActionsMetadata, entrypoint: "editor-actions-entry" },
	]);
	// Execute the installed generator's actual serialized descriptor boundary.
	const execute = new Function(
		"adaptSandboxEntry",
		"pluginDef0",
		`${generated
			.replace(/^import .*;$/gm, "")
			.replace(
				"export function plugins()",
				"function plugins()",
			)}\nreturn plugins();`,
	);
	return execute(adaptSandboxEntry, plugin)[0];
}

vi.mock("cloudflare:workers", () => ({
	env: {
		PLATFORM_API_URL: "https://api.tedix.dev",
		CMS_SITE_ID: "11111111-1111-4111-8111-111111111111",
	},
}));
vi.mock("emdash", () => ({
	definePlugin: (definition: unknown) => definition,
}));
const draft = {
	collection: "posts",
	entryId: "entry",
	locale: "de",
	baseRevision: "rev",
	invocationId: "invocation-123456",
	fields: { title: "Unsaved title" },
};
const entry = {
	id: draft.entryId,
	locale: draft.locale,
	revision: draft.baseRevision,
};
const textFields = ["title", "meta_description"].map((slug) => ({
	slug,
	label: slug,
	type: "string",
	translatable: true,
	required: true,
}));
const proposed = {
	invocationId: draft.invocationId,
	entryId: draft.entryId,
	locale: draft.locale,
	baseRevision: draft.baseRevision,
	values: { title: "Proposed title" },
};
let calls: Array<{
	url: string;
	headers: Headers;
	body: { json: Record<string, unknown> };
}>;
const context = (result: Record<string, unknown> = proposed): RouteContext =>
	({
		input: { type: "editor_action", draft },
		request: new Request(
			"https://acme.cms.tedix.dev/_emdash/api/editor/actions/rewrite",
			{ headers: { Cookie: "DS=editor-session; DSR=never-forward-refresh" } },
		),
		user: { id: "native-user", role: 40 },
		ui: {
			surface: "content-editor-action",
			locale: "en",
			direction: "ltr",
			contentLocale: "de",
			entry: { collection: "posts", id: "entry", locale: "de", version: 1 },
		},
		http: {
			fetch: async (url: string, init: RequestInit) => {
				calls.push({
					url,
					headers: new Headers(init.headers),
					body: JSON.parse(String(init.body)),
				});
				return Response.json({ json: result });
			},
		},
	}) as unknown as RouteContext;
beforeEach(() => {
	calls = [];
});
describe("native editor proposals", () => {
	it("runs the registered private rewrite route with the editor session and site-scoped draft", async () => {
		const { rewrite } = registerThroughNativeModule().routes;
		expect(rewrite.public).not.toBe(true);
		expect(rewrite.permission).toBe("content:edit_any");
		const result = await rewrite.handler(context());
		expect(result.patch).toEqual({
			type: "editor-draft-patch",
			operations: [{ op: "set", field: "title", value: "Proposed title" }],
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe(
			"https://api.tedix.dev/rpc/sites/proposeCmsEditorDraft",
		);
		expect(calls[0]!.headers.get("Authorization")).toBe(
			"Bearer editor-session",
		);
		expect(calls[0]!.body.json).toEqual({
			siteId: "11111111-1111-4111-8111-111111111111",
			action: "rewrite",
			draft,
		});
		expect([...calls[0]!.headers.values()].join()).not.toContain(
			"never-forward-refresh",
		);
	});
	it("translates to the content locale rather than the UI locale", async () => {
		await proposeTextAction(context(), "translate");
		expect(calls[0]!.body.json.targetLocale).toBe("de");
	});
	it.each(["entryId", "locale", "baseRevision", "invocationId"] as const)(
		"rejects entire mismatched %s proposal",
		async (key) => {
			const result = await proposeTextAction(
				context({ ...proposed, [key]: "other" }),
				"rewrite",
			);
			expect(result).not.toHaveProperty("patch");
			expect(result.toast.type).toBe("error");
		},
	);
	it("rejects an added unselected field", async () => {
		const result = await proposeTextAction(
			context({ ...proposed, values: { title: "New", extra: "Denied" } }),
			"rewrite",
		);
		expect(result).not.toHaveProperty("patch");
	});
	it("does not contact the API when the draft locale differs from the open entry", async () => {
		const ctx = context();
		ctx.input = { type: "editor_action", draft: { ...draft, locale: "fr" } };
		await proposeTextAction(ctx, "rewrite");
		expect(calls).toHaveLength(0);
	});
	it("does not contact the API without an editor session", async () => {
		const ctx = context();
		ctx.request = new Request(ctx.request.url);
		await proposeTextAction(ctx, "rewrite");
		expect(calls).toHaveLength(0);
	});
	it("SEO panel does not infer on load and returns suggestions without patch on explicit action", async () => {
		const ctx = context({
			...proposed,
			values: {},
			seo: { title: "SEO title", description: "SEO description" },
		});
		ctx.input = { type: "panel_load" };
		await seoPanel(ctx);
		expect(calls).toEqual([]);
		ctx.input = { type: "block_action", action_id: "propose_seo", draft };
		const result = await seoPanel(ctx);
		expect(result).not.toHaveProperty("patch");
		expect(result.blocks[0]).toMatchObject({
			type: "fields",
			fields: [{ value: "SEO title" }, { value: "SEO description" }],
		});
		expect(calls).toHaveLength(1);
	});
	it.each(["http://attacker.test", "https://user:pass@attacker.test"])(
		"refuses to forward credentials to %s",
		async (origin) => {
			const fetch = vi.fn();
			await expect(
				callEditorPlatformRpc(origin, ["sites"], {}, "session", fetch),
			).rejects.toThrow("origin");
			expect(fetch).not.toHaveBeenCalled();
		},
	);
});

describe("installed native host draft guards", () => {
	const collection = { slug: "posts", fields: textFields };
	const nativeRequest = { ...draft, generation: 4 };
	const validate = (request: unknown) =>
		validateEditorDraftRequest({
			request,
			collection,
			entry,
			readSelector: { translatable: true },
			patchSelector: { translatable: true },
			canRead: true,
			canPatch: true,
		});
	it.each(["entryId", "locale", "baseRevision"])(
		"rejects stale %s before invocation",
		(key) => {
			expect(validate({ ...nativeRequest, [key]: "changed" })).toMatchObject({
				code: "EDITOR_DRAFT_STALE",
			});
		},
	);
	it.each([
		[
			"EDITOR_DRAFT_FIELD_FORBIDDEN",
			{ op: "set", field: "seo", value: "Forbidden" },
		],
		[
			"EDITOR_DRAFT_INVALID",
			{ op: "set", field: "meta_description", value: 42 },
		],
	] as const)("rejects an entire patch with %s", (code, operation) => {
		expect(
			validateEditorDraftPatch({
				collection,
				allowedFields: new Set(["title", "meta_description"]),
				patch: {
					type: "editor-draft-patch",
					operations: [
						{ op: "set", field: "title", value: "Valid" },
						operation,
					],
				},
			}),
		).toMatchObject({ code });
	});
});

describe("native editor descriptor registration", () => {
	it("allows only the configured API host at the installed native HTTP boundary", async () => {
		const registered = registerThroughNativeModule();
		const fetch = vi.fn(async () => Response.json({ accepted: true }));
		const http = createHttpAccess(
			registered.id,
			registered.allowedHosts,
			fetch,
		);
		await expect(
			http.fetch("https://api.tedix.dev/rpc/sites/proposeCmsEditorDraft"),
		).resolves.toBeInstanceOf(Response);
		await expect(
			http.fetch("https://attacker.example/rpc/sites/proposeCmsEditorDraft"),
		).rejects.toThrow(/not allowed/);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe("installed native browser draft capture", () => {
	it("captures only title and description from a homepage larger than the API bound", async () => {
		// The admin ships its private helpers in its chunks' source maps. Execute
		// those installed functions rather than recreate selection/capture here.
		const dist = new URL(
			"../../templates/tedix/node_modules/@emdash-cms/admin/dist/",
			import.meta.url,
		);
		const maps = readdirSync(dist)
			.filter((name) => name.endsWith(".js.map"))
			.map(
				(name) =>
					JSON.parse(readFileSync(new URL(name, dist), "utf8")) as {
						sources: string[];
						sourcesContent?: string[];
					},
			);
		const source = (suffix: string) => {
			for (const map of maps) {
				const index = map.sources.findIndex((path) => path.endsWith(suffix));
				if (index >= 0 && map.sourcesContent?.[index])
					return map.sourcesContent[index]!;
			}
			throw new Error(`Installed admin source missing: ${suffix}`);
		};
		const nativeRequire = createRequire(
			new URL("../../templates/tedix/package.json", import.meta.url),
		);
		const { transformSync } = nativeRequire("esbuild");
		const compile = (input: string) =>
			transformSync(input, { loader: "ts", format: "cjs", target: "es2022" })
				.code;
		// The selection helper imports the admin's shipped api-path module.
		const apiPathModule = await import(new URL("api-path.js", dist).href);
		const selectionModule = { exports: {} as Record<string, any> };
		new Function(
			"module",
			"exports",
			"require",
			compile(source("sandboxed-editor-extensions.ts")),
		)(selectionModule, selectionModule.exports, (id: string) => {
			if (id === "../api-path.js") return apiPathModule;
			throw new Error(`Unexpected admin import: ${id}`);
		});
		const editor = source("ContentEditor.tsx");
		const captureStart = editor.indexOf(
			"const captureEditorDraft = React.useCallback(",
		);
		const callbackStart = editor.indexOf("(access:", captureStart);
		const callbackEnd = editor.indexOf("\n\t\t[fields, room],", callbackStart);
		if (captureStart < 0 || callbackStart < 0 || callbackEnd < 0)
			throw new Error("Installed native capture callback missing");
		const captureSource = editor
			.slice(callbackStart, callbackEnd)
			.trim()
			.replace(/,$/, "");
		const formData = {
			title: "Unsaved homepage title",
			meta_description: "Unsaved homepage description",
			content: [
				{ _type: "tedix_hero", headline: "Custom content".repeat(5000) },
			],
			search_text: "Derived search text".repeat(4000),
		};
		const fields = Object.fromEntries(
			Object.keys(formData).map((slug) => [slug, { translatable: true }]),
		);
		const captureModule = { exports: {} as Record<string, any> };
		new Function(
			"module",
			"exports",
			"selectEditorDraftFields",
			"fields",
			"editorContextRef",
			"formDataRef",
			"editorGenerationRef",
			"room",
			compile(`export default ${captureSource};`),
		)(
			captureModule,
			captureModule.exports,
			selectionModule.exports.selectEditorDraftFields,
			fields,
			{ current: { ...draft, collection: "pages" } },
			{ current: formData },
			{ current: 4 },
			null,
		);
		const capture = captureModule.exports.default;
		expect(
			CmsEditorDraftSchema.safeParse({
				...draft,
				collection: "pages",
				fields: formData,
			}).success,
		).toBe(false);
		const registered = registerThroughNativeModule();
		const collection = { slug: "pages", fields: textFields };
		const { editorActions, editorPanels } = registered.admin as Pick<
			typeof editorActionsMetadata,
			"editorActions" | "editorPanels"
		>;
		expect(editorActions.map(({ route }) => route)).toEqual([
			"rewrite",
			"translate",
		]);
		expect(editorPanels.map(({ route }) => route)).toEqual(["seo"]);
		for (const { draft: access } of editorActions) {
			expect(access.patch.fields).toEqual(["title", "meta_description"]);
		}
		for (const access of [
			...editorActions.map((action) => action.draft),
			editorPanels[0]!.draft,
		]) {
			const captured = capture(access);
			const { generation: _generation, ...snapshot } = captured;
			expect(CmsEditorDraftSchema.safeParse(snapshot).success).toBe(true);
			const validated = validateEditorDraftRequest({
				request: captured,
				collection,
				entry,
				readSelector: access.read,
				patchSelector: "patch" in access ? access.patch : undefined,
				canRead: true,
				canPatch: "patch" in access,
			});
			expect(validated).toMatchObject({
				receipt: { generation: 4 },
			});
			expect(validated.snapshot.fields).toEqual({
				title: formData.title,
				meta_description: formData.meta_description,
			});
		}
	});
});
