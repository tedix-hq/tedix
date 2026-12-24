import { createHash } from "node:crypto";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";
import { prepareSiteTransferExport } from "./cms-proxy-transfer-export";
import { createSiteTransferImport } from "./cms-proxy-transfer-import";

const args = {
	sourceSlug: "source",
	targetSlug: "target",
	exportOperationId: "export_1",
};
const resumeArgs = { ...args, importOperationId: "import_1" };
const indexPath = "index/000000.ndjson";
const encoder = new TextEncoder();
const MAX_FILE_BYTES = 50 * 1024 * 1024;

// Emdash 0.42 format v1 canonical JSON: object keys in UTF-16 order, no whitespace.
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
			.join(",")}}`;
	return JSON.stringify(value);
}

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

let db: Awaited<ReturnType<typeof createMigratedPostgres>>["db"];

beforeAll(async () => {
	const pg = await createMigratedPostgres();
	db = pg.db;
	await pg.engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org_1', 'One', 'one'), ('other_org', 'Other', 'other');
		INSERT INTO cms_sites (id, organization_id, slug, name, status, canonical_url, template_slug, created_at, updated_at)
		VALUES
			('site-source', 'org_1', 'source', 'Source', 'active', 'https://source.test', 'tedix', '2026-01-01', '2026-01-01'),
			('site-target', 'org_1', 'target', 'Target', 'active', 'https://target.test', 'tedix', '2026-01-01', '2026-01-01'),
			('site-foreign', 'other_org', 'foreign', 'Foreign', 'active', 'https://foreign.test', 'tedix', '2026-01-01', '2026-01-01');
	`);
	return pg.close;
});

function unexpectedRequest(request: Request): never {
	throw new Error(`Unexpected ${request.method} ${request.url}`);
}

type Route = (request: Request) => Response | Promise<Response>;

function context({
	cmsDispatch = { fetch: unexpectedRequest },
	...overrides
}: Partial<Omit<CmsProxyContext, "cmsDispatch">> & {
	cmsDispatch?: { fetch: Route };
} = {}): CmsProxyContext {
	return {
		orgSlug: "source",
		isPlatformAdmin: true,
		forwardedAuth: undefined,
		serviceApiKey: undefined,
		internalAuthToken: undefined,
		environment: "production",
		db,
		loadTransferServiceKey: async (slug) => `ec_pat_${slug}`,
		cmsDispatch: cmsDispatch as unknown as Fetcher,
		...overrides,
	};
}

function humanIdentity(slug: string) {
	return {
		siteId: `site-${slug}`,
		slug,
		bundleEtag: `bundle-${slug}`,
		tenantId: "tenant",
		subject: "human-one",
		email: "editor@example.com",
		name: "Editor",
		role: 50 as const,
	};
}

function humanAuth() {
	return {
		humanAuthRequired: true,
		humanIdentity: humanIdentity("source"),
		internalAuthToken: "trusted",
		loadTransferHumanIdentity: async (slug: string) => humanIdentity(slug),
		loadTransferServiceKey: async () => {
			throw new Error("Human must not load PAT");
		},
	};
}

function download(body: BodyInit, file: { bytes: number; sha256: string }) {
	return new Response(body, {
		headers: { "Content-Length": String(file.bytes), ETag: `"${file.sha256}"` },
	});
}

function envelope(data: unknown): Response {
	return Response.json({ success: true, data });
}

function fileEntry(path: string, bytes: Uint8Array) {
	return { path, bytes: bytes.byteLength, sha256: digest(bytes) };
}

function fixture(
	media: Uint8Array | { bytes: number; sha256: string } = new Uint8Array([
		0, 255, 42, 17, 128,
	]),
) {
	const record = encoder.encode(
		`${canonicalJson({ kind: "setting", id: "site:title", value: "Example" })}\n`,
	);
	const mediaInfo =
		media instanceof Uint8Array
			? { bytes: media.byteLength, sha256: digest(media) }
			: media;
	const mediaEntry = { path: `media/${mediaInfo.sha256}`, ...mediaInfo };
	const entries = [
		mediaEntry,
		{ ...fileEntry("records/setting/000000.ndjson", record), records: 1 },
	];
	const index = encoder.encode(entries.map(canonicalJson).join("\n") + "\n");
	const indexEntry = {
		...fileEntry(indexPath, index),
		entries: entries.length,
	};
	const manifest = encoder.encode(
		canonicalJson({
			format: "emdash-site-package",
			formatVersion: "1",
			packageId: "package_1",
			originSiteId: "site_1",
			createdAt: "2026-09-28T00:00:00.000Z",
			createdByEmDashVersion: "0.42.0",
			profile: "full-transfer",
			features: ["media", "settings"],
			requiredFeatures: ["media", "settings"],
			locales: { default: "en", used: ["en"] },
			records: { setting: { count: 1, chunks: 1 } },
			media: { count: 1, totalBytes: mediaInfo.bytes },
			files: { count: 2, totalBytes: mediaInfo.bytes + record.byteLength },
			index: [indexEntry],
			transformations: [],
			fence: { attempts: 1 },
		}),
	);
	const files = new Map([
		[indexPath, index],
		["records/setting/000000.ndjson", record],
	]);
	if (media instanceof Uint8Array)
		files.set(mediaEntry.path, new Uint8Array(media));
	return { manifest, files, entries, indexEntry, mediaEntry };
}

type Fixture = ReturnType<typeof fixture>;

function transferDispatch(pkg: Fixture, routes: Record<string, Route>) {
	const manifestEntry = fileEntry("manifest", pkg.manifest);
	const packageDigest = `sha256:${manifestEntry.sha256}`;
	const handlers: Record<string, Route> = {
		"GET source exports/export_1": () =>
			envelope({ operation: { state: "complete", packageDigest } }),
		"GET source exports/export_1/manifest": () =>
			download(pkg.manifest, manifestEntry),
		"GET target imports/import_1": () =>
			envelope({ operation: { state: "uploading", packageDigest } }),
		"GET target imports/import_1/missing": () => envelope({ items: [] }),
		...routes,
	};
	const fetch = vi.fn((request: Request) => {
		const { hostname, pathname } = new URL(request.url);
		const slug = hostname.split(".")[0];
		const path = pathname.replace(/^\/_emdash\/api\/admin\/transfer\//, "");
		return (handlers[`${request.method} ${slug} ${path}`] ?? unexpectedRequest)(
			request,
		);
	});
	return { fetch };
}

function packageFileRoutes(pkg: Fixture, uploads: string[]) {
	const routes: Record<string, Route> = {};
	for (const [path, bytes] of pkg.files) {
		routes[`GET source exports/export_1/files/${path}`] = () =>
			download(bytes, fileEntry(path, bytes));
		routes[`PUT target imports/import_1/files/${path}`] = async (request) => {
			expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
			uploads.push(path);
			return envelope({ path, bytes: bytes.byteLength });
		};
	}
	return routes;
}

function expectFailure(response: ToolResult, message: string) {
	expect(response).toMatchObject({
		isError: true,
		content: [{ text: expect.stringContaining(message) }],
	});
}

describe("same-org Emdash binary transfer bridge", () => {
	it("rejects non-admin before owner lookup or PAT loading", async () => {
		const select = vi.spyOn(db, "select");
		onTestFinished(() => select.mockRestore());
		const loadTransferServiceKey = vi.fn(async () => "ec_pat_test");
		const ctx = context({
			isPlatformAdmin: false,
			loadTransferServiceKey,
		});
		expectFailure(
			await prepareSiteTransferExport(ctx, args),
			"Platform admin required",
		);
		expect(select).not.toHaveBeenCalled();
		expect(loadTransferServiceKey).not.toHaveBeenCalled();
	});

	it.each([
		{ owner: "other_org", targetSlug: "foreign" },
		{ owner: null, targetSlug: "missing" },
	])(
		"rejects target owner $owner before PAT loading or dispatch",
		async ({ targetSlug }) => {
			const loadTransferServiceKey = vi.fn(async () => "ec_pat_test");
			const fetch = vi.fn(unexpectedRequest);
			const ctx = context({
				loadTransferServiceKey,
				cmsDispatch: { fetch },
			});
			expectFailure(
				await createSiteTransferImport(ctx, { ...args, targetSlug }),
				"same organization",
			);
			expect(loadTransferServiceKey).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ reason: "missing", target: null },
		{ reason: "misbound", target: humanIdentity("source") },
		{
			reason: "another actor",
			target: { ...humanIdentity("target"), subject: "other" },
		},
	])("rejects a target human identity that is $reason", async ({ target }) => {
		const ctx = context({
			...humanAuth(),
			loadTransferHumanIdentity: async (slug) =>
				slug === "source" ? humanIdentity(slug) : target,
		});
		expectFailure(
			await prepareSiteTransferExport(ctx, args),
			"Verified human transfer identities required",
		);
	});

	it("creates and resumes a binary import using each site's own PAT", async () => {
		const pkg = fixture();
		const uploads: string[] = [];
		const dispatch = transferDispatch(pkg, {
			...packageFileRoutes(pkg, uploads),
			"POST target imports": async (request) => {
				expect(new Uint8Array(await request.arrayBuffer())).toEqual(
					pkg.manifest,
				);
				return envelope({ operation: { id: "import_1" }, created: true });
			},
			"GET target imports/import_1/missing": () =>
				envelope({
					items: uploads.includes(indexPath) ? pkg.entries : [pkg.indexEntry],
				}),
		});
		const ctx = context({ cmsDispatch: dispatch });
		const first = await createSiteTransferImport(ctx, args);
		expect(JSON.parse(first.content[0]!.text)).toMatchObject({
			importOperationId: "import_1",
			phase: "uploading",
		});
		expect(uploads).toEqual([indexPath]);
		const resumed = await createSiteTransferImport(ctx, resumeArgs);
		expect(resumed.isError).toBeUndefined();
		expect(uploads).toEqual([
			indexPath,
			...pkg.entries.map(({ path }) => path),
		]);
		expect(
			dispatch.fetch.mock.calls.filter(
				([request]) => request.method === "POST",
			),
		).toHaveLength(1);
		for (const [request] of dispatch.fetch.mock.calls) {
			const slug = new URL(request.url).hostname.split(".")[0];
			expect(request.headers.get("Authorization")).toBe(
				`Bearer ec_pat_${slug}`,
			);
		}
	});

	it("forwards the verified human identity for each site without a PAT", async () => {
		const pkg = fixture();
		const uploads: string[] = [];
		const dispatch = transferDispatch(pkg, {
			...packageFileRoutes(pkg, uploads),
			"GET target imports/import_1/missing": () =>
				envelope({ items: [pkg.mediaEntry] }),
		});
		const response = await createSiteTransferImport(
			context({ ...humanAuth(), cmsDispatch: dispatch }),
			resumeArgs,
		);
		expect(response.isError).toBeUndefined();
		expect(uploads).toEqual([pkg.mediaEntry.path]);
		for (const [request] of dispatch.fetch.mock.calls) {
			const slug = new URL(request.url).hostname.split(".")[0];
			expect(request.headers.has("Authorization")).toBe(false);
			expect(request.headers.get("X-Tedix-CMS-Forwarded-User-Auth")).toBe(
				"trusted",
			);
			expect(
				JSON.parse(atob(request.headers.get("X-Tedix-CMS-Human-Identity")!)),
			).toMatchObject({
				slug,
				subject: "human-one",
			});
		}
	});

	it("reuses a nonempty idempotency key after an ambiguous import-create response", async () => {
		const keys: Array<string | null> = [];
		const dispatch = transferDispatch(fixture(), {
			"POST target imports": (request) => {
				keys.push(request.headers.get("Idempotency-Key"));
				if (keys.length === 1) throw new Error("response lost after creation");
				return envelope({ operation: { id: "import_1" }, created: false });
			},
		});
		const ctx = context({ cmsDispatch: dispatch });
		expect((await createSiteTransferImport(ctx, args)).isError).toBe(true);
		const retried = await createSiteTransferImport(ctx, args);
		expect(JSON.parse(retried.content[0]!.text)).toMatchObject({
			importOperationId: "import_1",
			created: false,
		});
		expect(keys).toEqual([expect.stringMatching(/\S/), keys[0]]);
	});

	it("rejects a mismatched ETag before target upload", async () => {
		const pkg = fixture();
		const upload = vi.fn(unexpectedRequest);
		const dispatch = transferDispatch(pkg, {
			"GET target imports/import_1/missing": () =>
				envelope({ items: [pkg.indexEntry] }),
			[`GET source exports/export_1/files/${indexPath}`]: () =>
				download(pkg.files.get(indexPath)!, {
					...pkg.indexEntry,
					sha256: "0".repeat(64),
				}),
			[`PUT target imports/import_1/files/${indexPath}`]: upload,
		});
		const ctx = context({ cmsDispatch: dispatch });
		expectFailure(
			await createSiteTransferImport(ctx, resumeArgs),
			"ETag mismatch",
		);
		expect(upload).not.toHaveBeenCalled();
	});

	it("rejects unknown record kinds before fetching their bytes", async () => {
		const path = "records/not_a_kind/000000.ndjson";
		const fetchFile = vi.fn(unexpectedRequest);
		const dispatch = transferDispatch(fixture(), {
			"GET target imports/import_1/missing": () =>
				envelope({ items: [fileEntry(path, encoder.encode("{}\n"))] }),
			[`GET source exports/export_1/files/${path}`]: fetchFile,
		});
		const ctx = context({ cmsDispatch: dispatch });
		expectFailure(
			await createSiteTransferImport(ctx, resumeArgs),
			"Invalid or oversized file declaration",
		);
		expect(fetchFile).not.toHaveBeenCalled();
	});

	it.each([
		{ message: "File truncated", bytes: [1, 2, 3, 4] },
		{ message: "File exceeded declared size", bytes: [1, 2, 3, 4, 5, 6] },
		{ message: "File SHA-256 mismatch", bytes: [1, 2, 3, 4, 9] },
	])(
		"rejects a media stream before confirming upload: $message",
		async ({ bytes, message }) => {
			const pkg = fixture(new Uint8Array([1, 2, 3, 4, 5]));
			const media = pkg.mediaEntry;
			const confirm = vi.fn(() =>
				envelope({ path: media.path, bytes: media.bytes }),
			);
			const dispatch = transferDispatch(pkg, {
				"GET target imports/import_1/missing": () =>
					envelope({ items: [media] }),
				[`GET source exports/export_1/files/${media.path}`]: () =>
					download(new Uint8Array(bytes), media),
				[`PUT target imports/import_1/files/${media.path}`]: async (
					request,
				) => {
					await request.arrayBuffer();
					return confirm();
				},
			});
			const ctx = context({ cmsDispatch: dispatch });
			expectFailure(await createSiteTransferImport(ctx, resumeArgs), message);
			expect(confirm).not.toHaveBeenCalled();
		},
	);

	it("starts uploading near the 50 MiB ceiling before draining the source", async () => {
		const mediaBytes = MAX_FILE_BYTES - 1;
		const chunk = new Uint8Array(1024 * 1024);
		chunk[0] = 255;
		chunk[chunk.length - 1] = 17;
		const hasher = createHash("sha256");
		for (let offset = 0; offset < mediaBytes; offset += chunk.length)
			hasher.update(
				chunk.subarray(0, Math.min(chunk.length, mediaBytes - offset)),
			);
		const pkg = fixture({ bytes: mediaBytes, sha256: hasher.digest("hex") });
		const media = pkg.mediaEntry;
		let downloaded = 0;
		let uploaded = 0;
		const dispatch = transferDispatch(pkg, {
			"GET target imports/import_1/missing": () => envelope({ items: [media] }),
			[`GET source exports/export_1/files/${media.path}`]: () =>
				download(
					new ReadableStream({
						pull(controller) {
							const length = Math.min(chunk.length, mediaBytes - downloaded);
							controller.enqueue(chunk.subarray(0, length));
							downloaded += length;
							if (downloaded === mediaBytes) controller.close();
						},
					}),
					media,
				),
			[`PUT target imports/import_1/files/${media.path}`]: async (request) => {
				expect(downloaded).toBeLessThan(mediaBytes);
				expect(request.headers.get("Content-Length")).toBe(String(mediaBytes));
				const reader = request.body!.getReader();
				for (
					let chunk = await reader.read();
					!chunk.done;
					chunk = await reader.read()
				) {
					uploaded += chunk.value.byteLength;
				}
				return envelope({ path: media.path, bytes: uploaded });
			},
		});
		const ctx = context({ cmsDispatch: dispatch });
		expect(
			(await createSiteTransferImport(ctx, resumeArgs)).isError,
		).toBeUndefined();
		expect(uploaded).toBe(mediaBytes);
	});
});
