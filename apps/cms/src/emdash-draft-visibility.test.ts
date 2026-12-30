import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SchemaRegistry } from "emdash";
import { createDialect } from "emdash/db/sqlite";
import { POST as mcpPost } from "../templates/tedix/node_modules/emdash/dist/astro/routes/api/mcp.mjs";
import { onRequest as previewMiddleware } from "../templates/tedix/node_modules/emdash/dist/astro/middleware/request-context.mjs";
import { GET as restListGet } from "../templates/tedix/node_modules/emdash/dist/astro/routes/api/content/_collection_/index.mjs";
import {
	GET as readPage,
	PATCH as editPage,
} from "../templates/tedix/node_modules/emdash/dist/astro/routes/api/content/_collection_/_id_.mjs";
import { POST as createPreview } from "../templates/tedix/node_modules/emdash/dist/astro/routes/api/content/_collection_/_id_/preview-url.mjs";
import { POST as publishPage } from "../templates/tedix/node_modules/emdash/dist/astro/routes/api/content/_collection_/_id_/publish.mjs";
import { getRequestContext } from "../templates/tedix/node_modules/emdash/dist/request-context.mjs";
import { workspacePage } from "./workspace-page";
import type { AppBindings } from "./types";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("virtual:emdash/build", () => ({ devServer: false }));
vi.mock("astro:middleware", () => ({
	defineMiddleware: (handler: unknown) => handler,
}));
const siteId = "3407c332-a15f-49b6-8c67-5614b34c320b";
vi.mock("@tedix/db/core-store/scope", () => ({ coreQueryDb: () => ({}) }));
vi.mock("@tedix/db/queries/cms-sites/records", () => ({
	getCmsSiteByIdForOrganization: async () => ({
		id: siteId,
		slug: "example",
		canonicalUrl: "https://example.org",
		status: "active",
	}),
}));
vi.mock("./agent/cms-human-auth", async (original) => ({
	...(await original<typeof import("./agent/cms-human-auth")>()),
	resolveCmsEditorialSubject: async (
		_db: unknown,
		_env: unknown,
		slug: string,
		subject: string,
	) => ({
		identity: { siteId, slug, subject, role: 40 },
		denial: null,
	}),
}));
vi.mock("virtual:emdash/config", () => ({ default: {} }));
vi.mock("virtual:emdash/seed", () => ({
	seed: {
		version: "1",
		settings: {},
		collections: [
			{
				slug: "pages",
				label: "Pages",
				supports: ["drafts", "revisions"],
				fields: [{ slug: "title", label: "Title", type: "string" }],
			},
		],
	},
	userSeed: null,
}));

// Exercise the compiled runtime shipped in both tenant starters.
import { importEmDashInternal } from "./emdash-internals";

const TedixEmDashRuntime = await importEmDashInternal("EmDashRuntime");
describe("Emdash draft visibility", () => {
	const EmDashRuntime = TedixEmDashRuntime;
	type Runtime = InstanceType<typeof TedixEmDashRuntime>;
	const runtimes: Runtime[] = [];
	let testDir: string | undefined;

	afterEach(async () => {
		for (const runtime of runtimes) {
			await runtime.stopCron();
			await runtime.db.destroy();
		}
		runtimes.length = 0;
		if (testDir) await rm(testDir, { recursive: true, force: true });
		testDir = undefined;
	});

	it("keeps published values live-only while editors read staged revisions across a list page", async () => {
		testDir = await mkdtemp(join(tmpdir(), "tedix-emdash-draft-visibility-"));
		const url = `file:${join(testDir, "site.db")}`;
		const runtime = await EmDashRuntime.create({
			config: {
				database: {
					entrypoint: "draft-visibility",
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
		runtimes.push(runtime);

		const ids: string[] = [];
		for (const title of ["First live", "Second live"]) {
			const created = await runtime.handleContentCreate("pages", {
				data: { title },
				status: "published",
			});
			if (!created.success) throw new Error(created.error.message);
			ids.push(created.data.item.id);
		}
		for (const [index, id] of ids.entries()) {
			const updated = await runtime.handleContentUpdate("pages", id, {
				data: { title: `Private draft ${index + 1}` },
			});
			expect(updated.success).toBe(true);
		}

		const subscriberList = await runtime.handleContentList("pages", {
			status: "published",
			includeDrafts: false,
		});
		if (!subscriberList.success) throw new Error(subscriberList.error.message);
		expect(
			subscriberList.data.items
				.map((item: { data: { title: string } }) => item.data.title)
				.sort(),
		).toEqual(["First live", "Second live"]);
		for (const item of subscriberList.data.items) {
			expect(item.draftRevisionId).toBeNull();
			expect(item.liveData).toBeUndefined();
		}

		const subscriberGet = await runtime.handleContentGet(
			"pages",
			ids[0],
			undefined,
			{ includeDrafts: false },
		);
		if (!subscriberGet.success) throw new Error(subscriberGet.error.message);
		expect(subscriberGet.data.item.data.title).toBe("First live");
		expect(subscriberGet.data.item.draftRevisionId).toBeNull();
		expect(subscriberGet.data.item.liveData).toBeUndefined();

		const draftOnly = await runtime.handleContentCreate("pages", {
			data: { title: "Unpublished only" },
			status: "draft",
		});
		if (!draftOnly.success) throw new Error(draftOnly.error.message);

		const callMcp = async (
			role: number,
			name: string,
			args: Record<string, unknown>,
		) => {
			const request = new Request("http://localhost/_emdash/api/mcp", {
				method: "POST",
				headers: {
					accept: "application/json, text/event-stream",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			});
			const response = await mcpPost({
				request,
				locals: { emdash: runtime, user: { id: "test-user", role } },
			} as unknown as Parameters<typeof mcpPost>[0]);
			expect(response.status).toBe(200);
			const body = await response.text();
			const event =
				body
					.split("\n")
					.find((line) => line.startsWith("data: "))
					?.slice(6) ?? body;
			const payload = JSON.parse(event);
			return payload.result as {
				content: Array<{ type: string; text: string }>;
				isError?: boolean;
			};
		};
		const subscriberResult = await callMcp(10, "content_get", {
			collection: "pages",
			id: ids[0],
		});
		expect(
			JSON.parse(subscriberResult.content.at(0)?.text ?? "{}").item.data.title,
		).toBe("First live");
		const editorResult = await callMcp(40, "content_get", {
			collection: "pages",
			id: ids[0],
		});
		expect(
			JSON.parse(editorResult.content.at(0)?.text ?? "{}").item.data.title,
		).toBe("Private draft 1");
		const hidden = await callMcp(10, "content_get", {
			collection: "pages",
			id: draftOnly.data.item.id,
		});
		expect(hidden.isError).toBe(true);
		expect(hidden.content.at(0)?.text ?? "{}").toContain("[NOT_FOUND]");
		const subscriberPage = await callMcp(10, "content_list", {
			collection: "pages",
			status: "draft",
		});
		const subscriberItems = JSON.parse(
			subscriberPage.content.at(0)?.text ?? "{}",
		).items;
		expect(
			subscriberItems
				.map((item: { data: { title: string } }) => item.data.title)
				.sort(),
		).toEqual(["First live", "Second live"]);
		const editorPage = await callMcp(40, "content_list", {
			collection: "pages",
			status: "published",
		});
		expect(
			JSON.parse(editorPage.content.at(0)?.text ?? "{}").items[0].liveData,
		).toBeTruthy();
		const listRest = async (role: number, status: string) => {
			const url = new URL("http://localhost/_emdash/api/content/pages");
			url.searchParams.set("status", status);
			const response = await restListGet({
				params: { collection: "pages" },
				url,
				locals: { emdash: runtime, user: { id: "test-user", role } },
			} as unknown as Parameters<typeof restListGet>[0]);
			expect(response.status).toBe(200);
			return (await response.json()) as {
				success: boolean;
				data: {
					items: Array<{
						id: string;
						data: { title: string };
						status: string;
						draftRevisionId?: string | null;
						liveData?: { title: string };
					}>;
				};
			};
		};
		const restEditor = await listRest(40, "published");
		expect(restEditor.success).toBe(true);
		expect(
			restEditor.data.items
				.map((item) => [item.data.title, item.liveData?.title])
				.sort(),
		).toEqual([
			["Private draft 1", "First live"],
			["Private draft 2", "Second live"],
		]);
		for (const item of restEditor.data.items) {
			expect(item.draftRevisionId).toBeTruthy();
		}
		const restSubscriber = await listRest(10, "draft");
		expect(
			restSubscriber.data.items.map((item) => item.data.title).sort(),
		).toEqual(["First live", "Second live"]);
		for (const item of restSubscriber.data.items) {
			expect(item.status).toBe("published");
			expect(item.draftRevisionId).toBeUndefined();
			expect(item.liveData).toBeUndefined();
		}
		const restDrafts = await listRest(40, "draft");
		expect(restDrafts.data.items.map((item) => item.id)).toEqual([
			draftOnly.data.item.id,
		]);
		const id = ids[0]!;
		const editor = { id: "editor", role: 40 };
		await runtime.db
			.insertInto("users")
			.values({ ...editor, email: "editor@example.org" })
			.execute();
		const dispatch = async (url: string, init: RequestInit) => {
			const request = new Request(url, init);
			const pathname = new URL(url).pathname;
			const path = `/_emdash/api/content/pages/${id}`;
			expect(pathname).toMatch(
				new RegExp(`^${path}(?:/(preview-url|publish))?$`),
			);
			expect(
				JSON.parse(atob(request.headers.get("X-Tedix-CMS-Human-Identity")!)),
			).toMatchObject({ subject: editor.id, siteId });
			expect(request.headers.has("Authorization")).toBe(false);
			const route =
				pathname === `${path}/preview-url`
					? createPreview
					: pathname === `${path}/publish`
						? publishPage
						: request.method === "PATCH"
							? editPage
							: readPage;
			return route({
				request,
				url: new URL(url),
				params: { collection: "pages", id },
				locals: { user: editor, emdash: runtime },
			} as unknown as Parameters<typeof route>[0]);
		};
		const env = {
			CMS_INTERNAL_AUTH_TOKEN: "test-only",
			CMS_DISPATCH: { fetch: dispatch },
		} as unknown as AppBindings;
		const send = (action: string, input: Record<string, unknown>) =>
			workspacePage(env, "example", {
				organizationId: "org-example",
				userId: editor.id,
				request: { action, input: { siteId, id, ...input } },
			});
		const read = async () =>
			(await (await send("sites.pageDraft", {})).json()) as {
				data: {
					_rev: string;
					item: { data: { title: string }; status: string };
				};
			};
		const { _rev } = (await read()).data;
		const edit = { _rev, data: { title: "Workspace edit" } };
		const saved = await send("sites.editPageDraft", edit);
		expect(saved.status).toBe(200);
		const { data: savedDraft } = (await saved.json()) as {
			data: { _rev: string };
		};
		expect((await read()).data.item).toMatchObject({
			status: "published",
			data: edit.data,
		});
		expect((await send("sites.editPageDraft", edit)).status).toBe(409);

		const preview = await send("sites.previewPageDraft", { path: "/" });
		expect(preview.status).toBe(200);
		const {
			data: { url: signedUrl },
		} = (await preview.json()) as { data: { url: string } };
		const publicUrl = new URL("https://example.org/");
		expect(new URL(signedUrl).pathname).toBe("/");
		expect(new URL(signedUrl).origin).toBe(publicUrl.origin);
		const render = async (url: URL) => {
			const response = await previewMiddleware(
				{
					url,
					locals: { emdash: runtime },
					cookies: { get: () => undefined },
				} as unknown as Parameters<typeof previewMiddleware>[0],
				async () => {
					const includeDrafts = getRequestContext()?.preview?.id === id;
					const result = await runtime.handleContentGet(
						"pages",
						id,
						undefined,
						{
							includeDrafts,
						},
					);
					return new Response(result.data.item.data.title);
				},
			);
			if (!response) throw new Error("Preview middleware did not render");
			return response;
		};
		expect(await (await render(publicUrl)).text()).toBe("First live");
		const previewPage = await render(new URL(signedUrl));
		expect(previewPage.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await previewPage.text()).toBe("Workspace edit");
		expect((await send("sites.publishPage", { _rev })).status).toBe(409);
		expect(
			(await send("sites.publishPage", { _rev: savedDraft._rev })).status,
		).toBe(200);
		expect(await (await render(publicUrl)).text()).toBe("Workspace edit");

		await new SchemaRegistry(runtime.db).updateCollection("pages", {
			supports: ["drafts"],
		});
		const refused = await send("sites.editPageDraft", {
			_rev: (await read()).data._rev,
			data: { title: "Must not write through" },
		});
		expect(refused.status).toBe(409);
		expect(await refused.text()).toContain("does not keep revisions");
		expect(await (await render(publicUrl)).text()).toBe("Workspace edit");
	});
});
