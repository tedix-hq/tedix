import {
	env as workerEnv,
	exports as runtimeExports,
} from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { EmDashDB } from "./emdash-db";
import { digestCmsSiteSqlite } from "./emdash-digest";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import {
	signThemePreview,
	themeCandidateEtag,
	themeCandidateKey,
	THEME_PREVIEW_PATH,
	type CmsThemeCandidate,
} from "@tedix/provisioning/cms-theme-candidate";
import { COMPRESSED_CMS_BUNDLE_KEY } from "@tedix/provisioning/cms-bundle";
import { serveThemePreview as renderThemePreview } from "./theme-preview-response";
import { withTestCoreStore } from "./test-core-store";
import { cleanupThemeCandidates } from "./theme-candidate-cleanup";
import { themePreviewEntrypoint } from "./theme-preview-entrypoint";
import { lookupOrg, type OrgInfo } from "./cms-org-info";
import { getCmsRestoreEpoch } from "@tedix/db/queries/cms-restore-fences/fences";
import type { Env } from "./env";
import {
	ThemePreviewMedia,
	type ThemePreviewProps,
} from "./theme-preview-bindings";

vi.mock("./cms-org-info", () => ({
	lookupOrg: vi.fn(),
}));
vi.mock("@tedix/db/queries/cms-restore-fences/fences", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/cms-restore-fences/fences")
	>()),
	getCmsRestoreEpoch: vi.fn(),
}));
vi.mock("./tenant-restore-fence", async (original) => ({
	...(await original<typeof import("./tenant-restore-fence")>()),
	withSharedCmsRestorePermit: vi.fn(async (_env, _identity, run) => run()),
}));

const serveThemePreview = (...args: Parameters<typeof renderThemePreview>) =>
	withTestCoreStore(() => renderThemePreview(...args));

const secret = "test-preview-signing-secret";
function fixture() {
	const candidate: CmsThemeCandidate = {
		ready: true,
		id: `cms-test-${crypto.randomUUID()}`,
		siteId: "site-1",
		slug: "acme",
		restoreEpoch: 2,
		sourceCommit: "a".repeat(40),
		version: 7,
		expectedActiveVersion: 6,
		stagingAttemptId: "attempt",
		r2Prefix: "themes/acme/staging/attempt/",
		etag: "b".repeat(64),
		createdAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
	};
	const objects = new Map<string, ArrayBuffer | string>([
		[
			themeCandidateKey(candidate.slug, candidate.id),
			JSON.stringify(candidate),
		],
	]);
	const bucket = {
		get: vi.fn(async (key: string) => {
			const value = objects.get(key);
			return value === undefined
				? null
				: {
						body: new Blob([value]).stream(),
						json: async () => JSON.parse(String(value)),
					};
		}),
		list: vi.fn(async ({ prefix }: { prefix: string }) => ({
			objects: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
			truncated: false,
		})),
		delete: vi.fn(async (keys: string | string[]) => {
			for (const key of typeof keys === "string" ? [keys] : keys)
				objects.delete(key);
		}),
		put: vi.fn(async (key: string, value: string) => {
			objects.set(key, value);
		}),
	};
	const org = {
		siteId: candidate.siteId,
		slug: candidate.slug,
		publicSiteUrl: "https://acme.test",
		r2BucketName: "media",
		publicPathPrefix: "",
		siteTitle: "Acme",
		defaultLocale: "en",
	} as OrgInfo;
	vi.mocked(lookupOrg).mockResolvedValue(org);
	vi.mocked(getCmsRestoreEpoch).mockResolvedValue(2);
	const env = {
		LOADER: (workerEnv as unknown as Env).LOADER,
		DB_DO: (workerEnv as unknown as Env).DB_DO,
		TENANT_BUNDLES: bucket,
		CMS_INTERNAL_AUTH_TOKEN: secret,
		ENVIRONMENT: "production",
	} as unknown as Env;
	const url = async (token?: string) =>
		`https://acme.cms.tedix.dev${THEME_PREVIEW_PATH}${candidate.id}/${token ?? (await signThemePreview(secret, candidate))}/`;
	const stageBundle = async (source: string) => {
		const modules = { "entry.mjs": { js: source } };
		candidate.etag = await themeCandidateEtag(modules);
		objects.set(
			themeCandidateKey(candidate.slug, candidate.id),
			JSON.stringify(candidate),
		);
		objects.set(
			`${candidate.r2Prefix}${COMPRESSED_CMS_BUNDLE_KEY}`,
			await new Response(
				new Blob([JSON.stringify({ mainModule: "entry.mjs", modules })])
					.stream()
					.pipeThrough(new CompressionStream("gzip")),
			).arrayBuffer(),
		);
	};
	const render = (exports: unknown = runtimeExports) =>
		vi.fn(async (_c: CmsThemeCandidate, _o: OrgInfo, request: Request) =>
			themePreviewEntrypoint(
				env,
				{ exports } as unknown as ExecutionContext,
				candidate,
				org,
			).fetch(request),
		);
	return { candidate, bucket, objects, env, org, url, stageBundle, render };
}

async function liveDatabase(env: Env, candidate: CmsThemeCandidate) {
	const stub = env.DB_DO.get(
		env.DB_DO.idFromName(candidate.slug),
	) as unknown as DurableObjectStub<EmDashDB>;
	await runInDurableObject(stub, async (instance, state) => {
		await state.storage.deleteAll();
		// Admission itself is covered by the restore-permit tests; keep the SQLite copy real.
		Object.assign(instance, {
			withDatabasePermit: async (
				_identity: unknown,
				run: () => Promise<unknown>,
			) => run(),
		});
	});
	return stub;
}

beforeEach(() => vi.clearAllMocks());

describe("theme preview media reads", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function getMedia() {
		const { candidate, env, org } = fixture();
		return ThemePreviewMedia.prototype.get.call(
			{ env, ctx: { props: { ...candidate, bucketName: org.r2BucketName } } },
			"image.png",
		);
	}

	test("returns the actual body size and metadata without a declared size", async () => {
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(new TextEncoder().encode("image"), {
					headers: { etag: '"preview"', "content-type": "image/png" },
				}),
		);
		const media = await getMedia();
		expect(media).toMatchObject({
			size: 5,
			httpEtag: '"preview"',
			httpMetadata: { contentType: "image/png" },
		});
		expect(await new Response(media?.body).text()).toBe("image");
	});

	test("rejects an oversized Content-Length before locking the body", async () => {
		const body = new ReadableStream<Uint8Array>();
		const getReader = vi.spyOn(body, "getReader");
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(body, { headers: { "content-length": "10485761" } }),
		);
		await expect(getMedia()).rejects.toThrow("Preview media exceeds");
		expect(getReader).not.toHaveBeenCalled();
	});

	test("cancels the body when actual bytes exceed the cap despite a smaller Content-Length", async () => {
		const chunk = new Uint8Array(6 * 1024 * 1024);
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk);
				controller.enqueue(chunk);
			},
			cancel,
		});
		vi.stubGlobal(
			"fetch",
			async () => new Response(body, { headers: { "content-length": "1" } }),
		);
		await expect(getMedia()).rejects.toThrow("Preview media exceeds");
		expect(cancel).toHaveBeenCalledOnce();
	});

	test.each(["headers", "body"])(
		"times out while waiting for %s",
		async (phase) => {
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(10));
			vi.stubGlobal(
				"fetch",
				(_url: string, { signal }: { signal: AbortSignal }) => {
					if (phase === "headers") {
						return new Promise<Response>((_, reject) => {
							signal.addEventListener("abort", () => reject(signal.reason));
						});
					}
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								signal.addEventListener("abort", () =>
									controller.error(signal.reason),
								);
							},
						}),
					);
				},
			);
			await expect(getMedia()).rejects.toThrow("Preview media read timed out");
		},
	);
});

describe("private built theme preview", () => {
	test("returns isolate redirects and null-body statuses without leaving the preview", async () => {
		const { candidate, env, url, stageBundle, ...f } = fixture();
		await liveDatabase(env, candidate);
		await stageBundle(
			"export default {fetch(request) {const path = new URL(request.url).pathname; if(path === '/empty') return new Response(null,{status:204}); if(path === '/unchanged') return new Response(null,{status:304}); return Response.redirect(path === '/external' ? 'https://cdn.test/image.svg' : 'https://acme.test/_astro/image.svg',302);}}",
		);
		const previewUrl = await url();
		const render = f.render();
		for (const [path, status, location] of [
			["images/backed/bmwk.svg", 302, previewUrl + "_astro/image.svg"],
			["external", 302, "https://cdn.test/image.svg"],
			["empty", 204, null],
			["unchanged", 304, null],
		] as const) {
			const response = await serveThemePreview(
				new Request(previewUrl + path),
				env,
				render,
			);
			expect(response.status).toBe(status);
			expect(response.headers.get("Location")).toBe(location);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
			expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
			expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
			if (status !== 302) expect(response.body).toBeNull();
		}
		expect(render.mock.calls[0]![2].redirect).toBe("manual");
	});
	test("loads candidate-only images referenced by scripts and keeps Astro assets private", async () => {
		const { candidate, objects, env, url } = fixture();
		const previewUrl = await url();
		const script =
			'new Image().src="/images/tools/preview%20only.svg?v=2"; const deps=["/_astro/chunk.js"]; import("/_astro/"+name); const keep=["https://cdn.test/_astro/x.js","prefix/_astro/x.js","/_astrology/x.js","https://cdn.test/images/live.svg","//cdn.test/images/live.svg","/images-extra/live.svg"];';
		const image =
			'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
		objects.set(candidate.r2Prefix + "images/tools/preview only.svg", image);
		objects.set(candidate.r2Prefix + "static/app.js", script);
		const render = vi.fn(
			async () =>
				new Response(
					'<link rel="preload" href="/_astro/font.woff2"><script>' +
						script +
						'</script><style>@font-face{src:url("/_astro/font.woff2")} .x{background:url(/_astro/image.png)}</style><div style="background:url(/_astro/image.png)"></div>',
					{
						headers: {
							"Content-Type": "text/html",
							"Set-Cookie": "session=bad",
						},
					},
				),
		);
		const response = await serveThemePreview(
			new Request(previewUrl),
			env,
			render,
		);
		const html = await response.text();
		const asset = await serveThemePreview(
			new Request(previewUrl + "_astro/app.js"),
			env,
			render,
		);
		const js = await asset.text();
		for (const text of [html, js]) {
			expect(text).toContain(previewUrl + "_astro/chunk.js");
			expect(text).toContain(previewUrl + "_astro/");
			for (const keep of [
				"https://cdn.test/_astro/x.js",
				"prefix/_astro/x.js",
				"/_astrology/x.js",
				"https://cdn.test/images/live.svg",
				"//cdn.test/images/live.svg",
				"/images-extra/live.svg",
			])
				expect(text).toContain(keep);
		}
		const imageUrl = js.match(/new Image\(\)\.src="([^"]+)"/)![1]!;
		expect(imageUrl).toBe(previewUrl + "images/tools/preview%20only.svg?v=2");
		expect(html).toContain(`new Image().src="${imageUrl}"`);
		const imageResponse = await serveThemePreview(
			new Request(imageUrl),
			env,
			render,
		);
		expect(imageResponse.status).toBe(200);
		expect(imageResponse.headers.get("Content-Type")).toBe("image/svg+xml");
		expect(imageResponse.headers.get("Cache-Control")).toBe(
			"private, no-store",
		);
		expect(await imageResponse.text()).toBe(image);
		expect(render).toHaveBeenCalledTimes(1);
		expect(html).toContain('url("' + previewUrl + '_astro/font.woff2")');
		expect(html).toContain("url(" + previewUrl + "_astro/image.png)");
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(asset.headers.get("Content-Type")).toBe("application/javascript");
	});
	test("keeps resized picture addresses built by scripts in the preview", async () => {
		const { candidate, objects, env, url } = fixture();
		const previewUrl = await url();
		const script =
			"const resized=(e,t)=>`/_image?href=${encodeURIComponent(e)}&w=${t}&h=${t}&f=webp`;" +
			'const keep=["https://cdn.test/_image?href=a","/_images?href=a"];';
		objects.set(candidate.r2Prefix + "static/assets.js", script);
		const render = vi.fn(
			async (_candidate: CmsThemeCandidate, _org: OrgInfo, request: Request) =>
				new URL(request.url).pathname === "/_image"
					? new Response("candidate picture", {
							headers: { "Content-Type": "image/webp" },
						})
					: new Response("<script>" + script + "</script>", {
							headers: { "Content-Type": "text/html" },
						}),
		);
		for (const path of ["_astro/assets.js", ""]) {
			const response = await serveThemePreview(
				new Request(previewUrl + path),
				env,
				render,
			);
			const text = await response.text();
			expect(text).toContain(
				"`" + previewUrl + "_image?href=${encodeURIComponent(e)}&w=${t}",
			);
			expect(text).toContain('"https://cdn.test/_image?href=a"');
			expect(text).toContain('"/_images?href=a"');
		}
		const query = "?href=%2Fpreview-only.png&w=128&h=128&f=webp";
		const picture = await serveThemePreview(
			new Request(previewUrl + "_image" + query),
			env,
			render,
		);
		expect(await picture.text()).toBe("candidate picture");
		expect(picture.headers.get("Cache-Control")).toBe("private, no-store");
		expect(render.mock.lastCall![2].url).toBe(
			"https://acme.test/_image" + query,
		);
	});
	test("keeps Vite dependency preloads private after the helper adds its slash", async () => {
		const { candidate, objects, env, url } = fixture();
		const previewUrl = await url();
		const helper = "function(e){return`/`+e}";
		const script =
			'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["_astro/Lazy.ag52ZE9s.js","_astro/Lazy.a12.css","other.js"])))=>i.map(i=>d[i]);' +
			"const toUrl=" +
			helper +
			";" +
			'const unrelated=["_astro/not-a-dependency.js","prefix/_astro/x.js","/_astrology/x.js"];';
		objects.set(candidate.r2Prefix + "static/lazy.js", script);
		const render = vi.fn(
			async () =>
				new Response("<script>" + script + "</script>", {
					headers: { "Content-Type": "text/html" },
				}),
		);
		for (const path of ["_astro/lazy.js", ""]) {
			const response = await serveThemePreview(
				new Request(previewUrl + path),
				env,
				render,
			);
			const rewritten = await response.text();
			expect(rewritten).toContain("const toUrl=" + helper);
			const entries = JSON.parse(
				rewritten.match(/m\.f=(\[[^\]]*\])/)![1]!,
			) as string[];
			// This is the unchanged build helper, applied to the rewritten table.
			const toUrl = function (e: string) {
				return `/` + e;
			};
			expect(entries.map(toUrl)).toEqual([
				new URL(previewUrl).pathname + "_astro/Lazy.ag52ZE9s.js",
				new URL(previewUrl).pathname + "_astro/Lazy.a12.css",
				"/other.js",
			]);
			expect(rewritten).toContain('"_astro/not-a-dependency.js"');
			expect(rewritten).toContain('"prefix/_astro/x.js"');
			expect(rewritten).toContain('"/_astrology/x.js"');
		}
	});
	test.each([
		["png", "image/png"],
		["jpg", "image/jpeg"],
		["jpeg", "image/jpeg"],
		["webp", "image/webp"],
		["avif", "image/avif"],
		["gif", "image/gif"],
		["ico", "image/x-icon"],
	])("serves %s image bytes with their media type", async (extension, type) => {
		const { candidate, objects, env, url } = fixture();
		const bytes = new Uint8Array([0, 255, 1, 128]);
		objects.set(candidate.r2Prefix + "static/image." + extension, bytes.buffer);
		const response = await serveThemePreview(
			new Request((await url()) + "_astro/image." + extension),
			env,
			vi.fn(),
		);
		expect(response.headers.get("Content-Type")).toBe(type);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	test("renders the retained bundle in its own loader and keeps assets and links private", async () => {
		const { candidate, objects, env, url, stageBundle, ...f } = fixture();
		await liveDatabase(env, candidate);
		await stageBundle(
			`export default {fetch(request, env) { if (request.headers.has('cookie') || new URL(request.url).searchParams.has('_preview')) throw new Error('draft auth leaked'); return new Response('<html><head><title>Candidate 7</title><link rel="canonical" href="https://acme.test/"><link rel="stylesheet" href="/_astro/app.css"></head><body>Published content<a href="/about">About</a></body></html>', {headers:{'Content-Type':'text/html'}}); }}`,
		);
		objects.set(
			`${candidate.r2Prefix}static/app.css`,
			'@font-face {src:url("/_astro/font.woff2")}',
		);
		const previewUrl = await url();
		const render = f.render();
		const response = await serveThemePreview(
			new Request(`${previewUrl}?_preview=draft`, {
				headers: { Cookie: "session=owner", Authorization: "Bearer owner" },
			}),
			env,
			render,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
		const html = await response.text();
		expect(html).toContain("<title>Candidate 7</title>");
		expect(html).toContain('rel="canonical" href="https://acme.test/"');
		expect(html).toContain(`${previewUrl}_astro/app.css`);
		expect(html).toContain(`${previewUrl}about`);
		const asset = await serveThemePreview(
			new Request(`${previewUrl}_astro/app.css`),
			env,
			render,
		);
		expect(await asset.text()).toBe(
			`@font-face {src:url("${previewUrl}_astro/font.woff2")}`,
		);
		expect(render).toHaveBeenCalledTimes(1);
	});

	test.each([
		"missing",
		"invalid",
		"expired",
		"other-candidate",
		"other-site",
		"restored",
	])("rejects %s access without invoking the candidate", async (kind) => {
		const { candidate, env, url, objects } = fixture();
		let token = await signThemePreview(
			secret,
			candidate,
			kind === "expired" ? Date.now() - 7_200_000 : Date.now(),
		);
		if (kind === "missing") token = "";
		if (kind === "invalid")
			token = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
		if (kind === "other-candidate" || kind === "other-site") {
			objects.set(
				themeCandidateKey(candidate.slug, candidate.id),
				JSON.stringify({
					...candidate,
					...(kind === "other-candidate"
						? { etag: "c".repeat(64) }
						: { siteId: "site-2" }),
				}),
			);
		}
		if (kind === "restored") vi.mocked(getCmsRestoreEpoch).mockResolvedValue(3);
		const render = vi.fn();
		const response = await serveThemePreview(
			new Request(await url(token)),
			env,
			render,
		);
		expect(response.status).toBe(404);
		expect(render).not.toHaveBeenCalled();
	});

	test("loads island modules and hydrated image props from the candidate", async () => {
		const { candidate, objects, env, url } = fixture();
		const previewUrl = await url();
		const props = JSON.stringify({
			image: [
				0,
				{
					src: [0, "/_astro/new.svg"],
					srcset: [0, "/_astro/new.svg 1x, /images/new2.svg 2x"],
					caption: [0, "Unchanged text"],
					external: [0, "https://cdn.test/logo.svg"],
				},
			],
		});
		const render = vi.fn(
			async () =>
				new Response(
					`<astro-island component-url="/_astro/new.js" renderer-url="/_astro/renderer.js" before-hydration-url="/_astro/setup.js" props="${props.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></astro-island>`,
					{ headers: { "Content-Type": "text/html" } },
				),
		);
		const response = await serveThemePreview(
			new Request(previewUrl),
			env,
			render,
		);
		const html = await response.text();
		for (const filename of ["new.js", "renderer.js", "setup.js"]) {
			expect(html).toContain(`${previewUrl}_astro/${filename}`);
			objects.set(
				`${candidate.r2Prefix}static/${filename}`,
				`export default "${filename}"`,
			);
			const asset = await serveThemePreview(
				new Request(`${previewUrl}_astro/${filename}`),
				env,
				render,
			);
			expect(await asset.text()).toBe(`export default "${filename}"`);
		}
		expect(html).toContain(`${previewUrl}_astro/new.svg`);
		expect(html).toContain(`${previewUrl}images/new2.svg`);
		expect(html).toContain("Unchanged text");
		expect(html).toContain("https://cdn.test/logo.svg");
		expect(render).toHaveBeenCalledOnce();
	});

	test("migrates a throwaway copy, renders 200 and leaves every live row and schema unchanged", async () => {
		const { candidate, env, url, stageBundle, ...f } = fixture();
		const live = await liveDatabase(env, candidate);
		const before = await runInDurableObject(live, (_instance, state) => {
			state.storage.sql.exec(
				"CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
			);
			state.storage.sql.exec(
				"INSERT INTO users VALUES ('owner', 'Published author')",
			);
			state.storage.sql.exec("CREATE TABLE migrations (name TEXT PRIMARY KEY)");
			state.storage.sql.exec("CREATE VIRTUAL TABLE search USING fts5(body)");
			state.storage.sql.exec(
				"INSERT INTO search (rowid, body) VALUES (42, 'Published author')",
			);
			state.storage.sql.exec("CREATE UNIQUE INDEX users_name ON users(name)");
			state.storage.sql.exec(
				"CREATE TABLE byline (author TEXT REFERENCES users(name), body BLOB, upper_author TEXT GENERATED ALWAYS AS (upper(author)) STORED)",
			);
			state.storage.sql.exec(
				"INSERT INTO byline (author, body) VALUES ('Published author', X'0102')",
			);
			state.storage.sql.exec(
				"CREATE TRIGGER prevent_duplicate_copy AFTER INSERT ON users BEGIN INSERT INTO migrations VALUES ('unexpected trigger'); END",
			);
			return digestCmsSiteSqlite(state.storage.sql);
		});
		const source = `export default { async fetch(request, env) {
   if (process.env.EMDASH_MIGRATIONS_MODE !== 'auto' || env.EMDASH_MIGRATIONS_MODE !== 'auto') return new Response('Database migrations are required', {status: 503});
   const applied = await env.DB_DO.query("SELECT name FROM migrations WHERE name = '098_user_last_login'");
   if (applied.rows.length === 0) await env.DB_DO.batchQuery([{sql: 'ALTER TABLE users ADD COLUMN last_login_at TEXT'}, {sql: "INSERT INTO migrations VALUES ('098_user_last_login')"}]);
   const {rows} = await env.DB_DO.query('SELECT name, last_login_at FROM users');
   const byline = await env.DB_DO.query('SELECT upper_author, hex(body) AS body FROM byline');
   if (byline.rows[0].body !== '0102' || byline.rows[0].upper_author !== 'PUBLISHED AUTHOR') throw new Error('byline copy changed');
   const search = await env.DB_DO.query("SELECT body FROM search WHERE search MATCH 'Published' AND rowid = 42");
   const egress = (await fetch('https://example.com/')).status;
   return new Response(rows[0].name + ':' + rows[0].last_login_at + ':' + search.rows[0].body + ':' + egress, {headers: {'Content-Type': 'text/html'}});
  }};`;
		await stageBundle(source);
		type PreviewDatabaseOptions = {
			props: ThemePreviewProps & { databaseName: string };
		};
		const copies: string[] = [];
		const { ThemePreviewDatabase } = runtimeExports as unknown as {
			ThemePreviewDatabase(options: PreviewDatabaseOptions): Fetcher;
		};
		const render = f.render({
			...runtimeExports,
			ThemePreviewDatabase(options: PreviewDatabaseOptions) {
				copies.push(options.props.databaseName);
				return ThemePreviewDatabase(options);
			},
		});
		for (let request = 0; request < 2; request++) {
			const response = await serveThemePreview(
				new Request(await url()),
				env,
				render,
			);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(
				"Published author:null:Published author:403",
			);
		}
		expect(copies).toHaveLength(1);
		const copy = env.DB_DO.get(
			env.DB_DO.idFromName(copies[0]!),
		) as unknown as DurableObjectStub<EmDashDB>;
		const copyState = await runInDurableObject(
			copy,
			async (instance, state) => {
				expect(await instance.themePreviewDatabaseInitialized(copies[0]!)).toBe(
					true,
				);
				// Re-initializing skips the marker instead of double-loading rows.
				await instance.initializeThemePreviewDatabase(copies[0]!, [
					{ sql: "CREATE TABLE users (id TEXT PRIMARY KEY)" },
				]);
				return {
					rows: state.storage.sql
						.exec("SELECT name, last_login_at FROM users")
						.toArray(),
					alarm: await state.storage.getAlarm(),
				};
			},
		);
		expect(copyState.rows).toEqual([
			{ name: "Published author", last_login_at: null },
		]);
		expect(copyState.alarm).toBeGreaterThan(Date.now());
		expect(copyState.alarm).toBeLessThanOrEqual(
			Date.parse(candidate.expiresAt),
		);
		expect(
			await runInDurableObject(live, (_instance, state) =>
				digestCmsSiteSqlite(state.storage.sql),
			),
		).toBe(before);
		await runInDurableObject(live, async (instance) => {
			for (const operation of [
				() => instance.initializeThemePreviewDatabase(candidate.slug, []),
				() => instance.deleteThemePreviewDatabase(copies[0]!),
			])
				await expect(operation()).rejects.toThrow(
					"Not a disposable theme preview database",
				);
		});
	});

	test("expires candidates and removes only their isolated inputs", async () => {
		const { candidate, objects, bucket } = fixture();
		objects.set(`${candidate.r2Prefix}static/app.css`, "candidate");
		objects.set("acme/v6/bundle", "live");
		objects.set("static/acme/app.css", "live asset");
		await cleanupThemeCandidates(
			bucket as unknown as R2Bucket,
			Date.parse(candidate.expiresAt) + 1,
		);
		expect(objects.has(themeCandidateKey(candidate.slug, candidate.id))).toBe(
			false,
		);
		expect(objects.has(`${candidate.r2Prefix}static/app.css`)).toBe(false);
		expect(objects.get("acme/v6/bundle")).toBe("live");
		expect(objects.get("static/acme/app.css")).toBe("live asset");
	});
});
