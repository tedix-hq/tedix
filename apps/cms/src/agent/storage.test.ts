import * as coreClient from "@tedix/db/core-store/client";
import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tenantBundles } from "@tedix/db/schema/tenant-bundles";
import { cmsSites } from "../../../../packages/db/src/schema/cms-sites";
import { gzipSync, gunzipSync } from "node:zlib";
import type { CmsBundle } from "@tedix/provisioning/cms-bundle";
import type { McpServer } from "@tedix/mcp-shared/server";
import { DatabaseSync } from "node:sqlite";
import {
	activateTenantBundleVersion,
	listTenantBundleVersions,
	uploadTenantBundle,
} from "@tedix/provisioning/cms";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
	getCmsBundleDeployGeneration,
	getCmsDeployAdmission,
	reserveCmsDeployAdmission,
	getCmsAppMetadata,
	listCmsFleetBundles,
	getCmsHumanSiteAuthority,
	inspectCmsHumanAuthActivation,
	getCmsSiteDeployment,
	getCmsTemplateSelection,
	rollbackCmsTenantBundle,
	setCmsHumanAuthActivation,
} from "./storage";
import type { SiteBuilderToolContext } from "./tools-shared";
import { registerThemeTools } from "./tools-theme";

// Legacy D1 coverage includes batch interleavings and duplicate active bundles.
function createD1Fixture(withRestorePermitSite = false) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`CREATE TABLE tenant_bundles (
		id TEXT PRIMARY KEY,
		slug TEXT NOT NULL,
		version INTEGER NOT NULL,
		r2_prefix TEXT NOT NULL,
		main_module TEXT NOT NULL,
		etag TEXT NOT NULL,
		modules_json TEXT NOT NULL,
		source_revision TEXT,
		is_active INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
		deployed_at TEXT,
		deployed_by TEXT,
		summary TEXT,
		UNIQUE(slug, version)
	);
	CREATE TABLE cms_restore_permits (
		id TEXT PRIMARY KEY, site_id TEXT NOT NULL, slug TEXT NOT NULL,
		restore_epoch INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL,
		entered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`);
	if (withRestorePermitSite) {
		sqlite.exec(`
			CREATE TABLE cms_sites (
				id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
				name TEXT NOT NULL, description TEXT, status TEXT NOT NULL,
				canonical_url TEXT NOT NULL, custom_domain TEXT, public_path_prefix TEXT,
				template_slug TEXT NOT NULL, config TEXT, mcp_app_id TEXT,
				authoring_app_id TEXT, restore_epoch INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			INSERT INTO cms_sites (id, organization_id, slug, name, status, canonical_url,
				template_slug, created_at, updated_at)
			VALUES ('site-acme', 'org-acme', 'acme', 'Acme', 'active',
				'https://acme.example', 'tedix', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
			CREATE TABLE cms_restore_fences (
				site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, generation TEXT NOT NULL,
				capture_id TEXT NOT NULL, restore_epoch INTEGER, closed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
			);
			CREATE TABLE cms_deprovision_operations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued');
			CREATE TABLE cms_capture_cron_pauses (
				site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, capture_id TEXT NOT NULL,
				expires_at_unix INTEGER NOT NULL, drained_at_unix INTEGER
			);
		`);
	}
	let beforeBatch: (() => void) | undefined;
	const db = createD1Facade(sqlite);
	const batch = db.batch.bind(db);
	db.batch = <T>(statements: D1PreparedStatement[]) => {
		const hook = beforeBatch;
		beforeBatch = undefined;
		hook?.();
		return batch<T>(statements);
	};
	return {
		db,
		sqlite,
		beforeNextBatch(hook: () => void) {
			beforeBatch = hook;
		},
	};
}

function seedBundle(
	sqlite: DatabaseSync,
	version: number,
	isActive: boolean,
	slug = "acme",
): void {
	sqlite
		.prepare(
			`INSERT INTO tenant_bundles
			 (id, slug, version, r2_prefix, main_module, etag, modules_json,
			  is_active, deployed_at, deployed_by)
			 VALUES (?, ?, ?, ?, 'entry.mjs', ?, '["entry.mjs"]', ?, ?, ?)`,
		)
		.run(
			`bundle-${version}`,
			slug,
			version,
			`${slug}/v${version}/`,
			`etag-${version}`,
			isActive ? 1 : 0,
			new Date(2026, 0, version).toISOString(),
			`job-${version}`,
		);
}

function activeVersions(sqlite: DatabaseSync): number[] {
	return (
		sqlite
			.prepare(
				"SELECT version FROM tenant_bundles WHERE slug = 'acme' AND is_active = 1 ORDER BY version",
			)
			.all() as Array<{ version: number }>
	).map((row) => row.version);
}

describe("CMS bundle deploy generation", () => {
	it("remembers an Artifacts source after a later workspace bundle becomes active", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.query(
				`INSERT INTO tenant_bundles
				 (id, slug, version, r2_prefix, main_module, etag, modules_json, is_active, source_revision, deployed_at, deployed_by)
				 VALUES ('bundle-1','acme',1,'acme/v1/','entry.mjs','etag-1','["entry.mjs"]',false,$1,'2026-01-01T00:00:00Z','operator'),
				        ('bundle-2','acme',2,'acme/v2/','entry.mjs','etag-2','["entry.mjs"]',true,NULL,'2026-01-02T00:00:00Z','operator')`,
				[`artifacts-commit:${"a".repeat(40)}`],
			);
			await expect(getCmsBundleDeployGeneration(db, "acme")).resolves.toEqual({
				activeVersion: 2,
				nextVersion: 3,
				hasArtifactsHistory: true,
			});
			await expect(getCmsBundleDeployGeneration(db, "other")).resolves.toEqual({
				activeVersion: null,
				nextVersion: 1,
				hasArtifactsHistory: false,
			});
		} finally {
			await close();
		}
	});
});

function unpack(objects: Map<string, Uint8Array>, prefix: string): CmsBundle {
	return JSON.parse(
		gunzipSync(
			objects.get(`${prefix}__tedix_packed_bundle.json.gz`)!,
		).toString(),
	);
}
function writePack(
	objects: Map<string, Uint8Array>,
	prefix: string,
	bundle: CmsBundle,
) {
	objects.set(
		`${prefix}__tedix_packed_bundle.json.gz`,
		gzipSync(JSON.stringify(bundle)),
	);
}

function seedPack(
	sqlite: DatabaseSync,
	objects: Map<string, Uint8Array>,
	version: number,
	sources: Record<string, string>,
) {
	const modules = compiledModules(sources);
	sqlite
		.prepare(
			"UPDATE tenant_bundles SET modules_json = ? WHERE slug = 'acme' AND version = ?",
		)
		.run(JSON.stringify(Object.keys(modules)), version);
	writePack(objects, `acme/v${version}/`, { mainModule: "entry.mjs", modules });
}

function compiledModules(sources: Record<string, string>) {
	return {
		"entry.mjs": { js: "" },
		...Object.fromEntries(
			Object.entries(sources).map(([name, js]) => [name, { js }]),
		),
	};
}

function setModule(
	objects: Map<string, Uint8Array>,
	key: string,
	source: string,
) {
	const [, prefix, module] = key.match(/^([^/]+\/v\d+\/)(.+)$/)!;
	const bundle = unpack(objects, prefix!);
	bundle.modules[module!] = { js: source };
	writePack(objects, prefix!, bundle);
}

function createBucket() {
	const puts: string[] = [];
	const objects = new Map<string, Uint8Array>();
	return {
		puts,
		objects,
		bucket: {
			async put(key: string, value: ArrayBuffer | Uint8Array) {
				puts.push(key);
				objects.set(key, new Uint8Array(value));
			},
			async get(key: string) {
				const value = objects.get(key);
				return value === undefined
					? null
					: new Response(Uint8Array.from(value));
			},
		} as unknown as R2Bucket,
	};
}

function seedCompatibleBundle(
	sqlite: DatabaseSync,
	objects: Map<string, Uint8Array>,
	version: number,
	emdashVersion = "1.0.1",
	extraModules: Record<string, string> = {},
): void {
	seedPack(
		sqlite,
		objects,
		version,
		compatibleSources(emdashVersion, extraModules),
	);
}

function compatibleSources(
	emdashVersion: string,
	extraModules: Record<string, string>,
): Record<string, string> {
	return {
		"chunks/config_test.mjs": `//#region \\0virtual:emdash/config\nvar config_default = { "database": ${JSON.stringify({ type: "sqlite", entrypoint: "/app/src/lib/worker-loader-do-sql-runtime.ts", config: { binding: "DB_DO", name: "acme" }, supportsRequestScope: true })} };`,
		"chunks/dialect_test.mjs":
			'if (binding && typeof binding.query === "function" && typeof binding.batchQuery === "function") return binding;',
		"chunks/version-test.mjs": `var VERSION = "${emdashVersion}";`,
		...extraModules,
	};
}

async function createPostgresBundleFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-acme', 'Acme', 'acme');
		INSERT INTO cms_sites (id, organization_id, slug, name, status, canonical_url, template_slug, created_at, updated_at)
		VALUES ('site-acme', 'org-acme', 'acme', 'Acme', 'active',
		        'https://acme.example', 'tedix', '2026-01-01', '2026-01-01');
	`);
	const { bucket, objects, puts } = createBucket();
	async function seed(
		version: number,
		active: boolean,
		emdashVersion = "1.0.1",
		extraModules: Record<string, string> = {},
	) {
		const modules = compiledModules(
			compatibleSources(emdashVersion, extraModules),
		);
		await db.insert(coreClient.coreTable(db, tenantBundles)).values({
			id: `bundle-${version}`,
			slug: "acme",
			version,
			r2Prefix: `acme/v${version}/`,
			mainModule: "entry.mjs",
			etag: `etag-${version}`,
			modulesJson: Object.keys(modules),
			isActive: active,
			deployedAt: new Date(2026, 0, version).toISOString(),
			deployedBy: `job-${version}`,
		});
		writePack(objects, `acme/v${version}/`, {
			mainModule: "entry.mjs",
			modules,
		});
	}
	const active = async () =>
		(
			await engine.query<{ version: number | string }>(
				"SELECT version FROM tenant_bundles WHERE slug = 'acme' AND is_active ORDER BY version",
			)
		).rows.map(({ version }) => Number(version));
	const readConfig = async () =>
		(
			await engine.query<{
				config: { blog: { humanAssertionBundleEtag?: string } };
			}>("SELECT config FROM cms_sites WHERE id = 'site-acme'")
		).rows[0]?.config;
	return { db, engine, bucket, objects, puts, seed, active, readConfig };
}

const bundleFiles = {
	"entry.mjs": new TextEncoder().encode("export default { fetch() {} }"),
	"chunks/version-test.mjs": new TextEncoder().encode('var VERSION = "1.0.1";'),
};
const sourceRevision = {
	kind: "editable_source_digest" as const,
	value: "a".repeat(64),
};
const bundleUpload = {
	orgSlug: "acme",
	mainModule: "entry.mjs",
	files: bundleFiles,
	sourceRevision,
};

const emittedHumanAuthRoot =
	'import { i as authenticate$1, t as onRequest$8 } from "./chunks/middleware_current.mjs";\nvar authenticate = authenticate$1;\nasync function callAuth(request, authMode) { await authenticate(request, authMode.config); }';
const emittedHumanAuthChunk =
	'async function authenticateHumanAssertion(request, config) {\n\tconst assertion = request.headers.get("X-Tedix-CMS-Human-Assertion");\n\tif (!assertion) return null;\n\tconst runtime = env;\n\tconst keyText = runtime.CMS_HUMAN_AUTH_KEY;\n\tconst siteId = runtime.CMS_HUMAN_AUTH_SITE_ID;\n\tconst bundleEtag = runtime.CMS_HUMAN_AUTH_BUNDLE_ETAG;\n\tif (typeof keyText !== "string" || typeof siteId !== "string" || typeof bundleEtag !== "string") rejectDescopeAuth("human_assertion_disabled", "CMS human assertion is unavailable for this bundle");\n\tconst parts = assertion.split(".");\n\tif (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) rejectDescopeAuth("human_assertion_format", "Invalid CMS human assertion");\n\tconst [payloadText, signatureText] = parts;\n\tlet payload;\n\ttry {\n\t\tconst padded = payloadText.replace(/-/g, "+").replace(/_/g, "/");\n\t\tpayload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))));\n\t} catch {\n\t\trejectDescopeAuth("human_assertion_json", "Invalid CMS human assertion");\n\t}\n\tconst key = await crypto.subtle.importKey("raw", new TextEncoder().encode(keyText), {\n\t\tname: "HMAC",\n\t\thash: "SHA-256"\n\t}, false, ["verify"]);\n\tconst signatureBase64 = signatureText.replace(/-/g, "+").replace(/_/g, "/");\n\tlet signature;\n\ttry {\n\t\tsignature = Uint8Array.from(atob(signatureBase64), (char) => char.charCodeAt(0));\n\t} catch {\n\t\trejectDescopeAuth("human_assertion_signature", "Invalid CMS human assertion");\n\t}\n\tif (!await crypto.subtle.verify("HMAC", key, signature.buffer, new TextEncoder().encode(payloadText))) rejectDescopeAuth("human_assertion_signature", "Invalid CMS human assertion");\n\tconst now = Math.floor(Date.now() / 1e3);\n\tconst url = new URL(request.url);\n\tif (payload.siteId !== siteId || payload.bundleEtag !== bundleEtag || payload.slug !== runtime.ORG_SLUG || payload.tenantId !== resolveRequiredTenantId(config) || payload.method !== request.method.toUpperCase() || payload.path !== url.pathname + url.search || typeof payload.iat !== "number" || typeof payload.exp !== "number" || payload.iat > now + 5 || payload.iat < now - 30 || payload.exp <= now || payload.exp > payload.iat + 30 || ![\n\t\t10,\n\t\t40,\n\t\t50\n\t].includes(payload.role) || typeof payload.subject !== "string" || !payload.subject || typeof payload.email !== "string" || !payload.email || typeof payload.name !== "string" || !payload.name) rejectDescopeAuth("human_assertion_binding", "CMS human assertion is not valid for this request");\n\treturn {\n\t\temail: payload.email,\n\t\tname: payload.name,\n\t\trole: payload.role,\n\t\tsubject: payload.subject,\n\t\tmetadata: {\n\t\t\tdescopeUserId: payload.subject,\n\t\t\tauthProvider: "tedix-cms-human"\n\t\t}\n\t};\n}\nfunction readStringArray() {}\nasync function authenticate(request, config) {\n\tconst descopeConfig = config;\n\tconst internal = authenticateInternalRequest(request, descopeConfig);\n\tif (internal) return internal;\n\tconst assertedHuman = await authenticateHumanAssertion(request, descopeConfig);\n\tif (assertedHuman) return assertedHuman;\n\tconst projectId = resolveProjectId(descopeConfig);\n\tconst baseUrl = resolveBaseUrl(descopeConfig);\n\tconst tokens = extractDescopeTokens(request);\n\tif (!tokens) rejectDescopeAuth("missing_session", "No Descope session token found (Authorization header or DS cookie)");\n\tconst jwks = getJwks(projectId, baseUrl);\n\tlet payload;\n\ttry {\n\t\tpayload = (await jwtVerify(tokens.sessionJwt, jwks, { clockTolerance: 60 })).payload;\n\t} catch (err) {\n\t\tconst msg = err instanceof Error ? err.message : String(err);\n\t\trejectDescopeAuth(`jwt_validation:${err && typeof err === "object" && "code" in err ? String(err.code) : "unknown"}`, `Descope JWT validation failed: ${msg}`);\n\t}\n\ttry {\n\t\tassertDescopeSessionBoundary(payload, {\n\t\t\tbaseUrl,\n\t\t\tprojectId\n\t\t});\n\t} catch (error) {\n\t\tconst message = error instanceof Error ? error.message : String(error);\n\t\trejectDescopeAuth(message.includes("issuer") ? "issuer_mismatch" : "audience_mismatch", message);\n\t}\n\tconst email = payload.email;\n\tif (!email) rejectDescopeAuth("missing_email", "Descope JWT missing email claim");\n\tconst role = resolveDescopeTenantRole(payload, descopeConfig);\n\treturn {\n\t\temail,\n\t\tname: await resolveDisplayName({\n\t\t\tbaseUrl,\n\t\t\temail,\n\t\t\tpayload,\n\t\t\tprojectId,\n\t\t\trefreshJwt: tokens.refreshJwt\n\t\t}),\n\t\trole,\n\t\tsubject: payload.sub,\n\t\tmetadata: {\n\t\t\ttediId: payload.tediId,\n\t\t\tdescopeUserId: payload.descopeUserId,\n\t\t\ttenants: normalizeTenantsClaim(payload.tenants),\n\t\t\tpermissions: payload.permissions\n\t\t}\n\t};\n}\n//#endregion\n//#region node_modules/@standardserver/shared/dist/index.mjs\nexport { authenticate as i };';
function humanAuthModules(chunk = emittedHumanAuthChunk) {
	return {
		"virtual_astro_middleware.mjs": emittedHumanAuthRoot,
		"chunks/middleware_current.mjs": chunk,
	};
}

function createD1HumanAuthFixture() {
	const { db, sqlite, beforeNextBatch } = createD1Fixture();
	sqlite.exec(`CREATE TABLE organizations (id TEXT PRIMARY KEY, descope_tenant_id TEXT, metadata TEXT);
		CREATE TABLE cms_sites (id TEXT PRIMARY KEY, organization_id TEXT, slug TEXT, status TEXT,
			config TEXT, updated_at TEXT);
		INSERT INTO organizations VALUES ('org-one', 'tenant-owner', '{}');
		INSERT INTO cms_sites VALUES ('site-one', 'org-one', 'acme', 'active',
			'{"blog":{"authDescopeTenantId":"tenant-editorial","defaultLocale":"de"},"branding":{"name":"Acme"}}',
			CURRENT_TIMESTAMP);`);
	seedBundle(sqlite, 1, true);
	const { bucket, objects } = createBucket();
	seedPack(sqlite, objects, 1, humanAuthModules());
	const expected = {
		slug: "acme",
		expectedSiteId: "site-one",
		expectedTenantId: "tenant-editorial",
		expectedVersion: 1,
		expectedBundleEtag: "etag-1",
		expectedCurrentMarker: null,
	};
	return { db, sqlite, bucket, objects, expected, beforeNextBatch };
}

async function createPostgresHumanAuthFixture() {
	const fixture = await createPostgresBundleFixture();
	const { engine, seed } = fixture;
	await engine.exec(`
		UPDATE organizations SET descope_tenant_id = 'tenant-owner' WHERE id = 'org-acme';
		UPDATE cms_sites
		SET config = '{"blog":{"authDescopeTenantId":"tenant-editorial","defaultLocale":"de"},"branding":{"name":"Acme"}}'
		WHERE id = 'site-acme';
	`);
	await seed(1, true, "1.0.1", humanAuthModules());
	const setMarker = () =>
		engine.exec(`UPDATE cms_sites SET config = jsonb_set(
			config, '{blog,humanAssertionBundleEtag}', '"etag-1"'
		) WHERE id = 'site-acme'`);
	const expected = {
		slug: "acme",
		expectedSiteId: "site-acme",
		expectedTenantId: "tenant-editorial",
		expectedVersion: 1,
		expectedBundleEtag: "etag-1",
		expectedCurrentMarker: null,
	};
	return { ...fixture, expected, setMarker };
}

describe("CMS human auth activation", () => {
	it("reports stale values as conflicts and storage failures as unavailable in the tool result", async () => {
		const { db, sqlite, bucket, expected, beforeNextBatch } =
			createD1HumanAuthFixture();
		const { slug, ...expectedValues } = expected;
		type SetActivation = (
			args: Omit<Parameters<typeof setCmsHumanAuthActivation>[2], "slug">,
		) => Promise<unknown>;
		let setActivation: SetActivation | undefined;
		const server = {
			registerTool(name: string, _definition: unknown, call: SetActivation) {
				if (name === "set_human_auth_activation") setActivation = call;
			},
		} as unknown as McpServer;
		registerThemeTools(server, {
			db,
			bundlesBucket: bucket,
			orgSlug: slug,
			isPlatformAdmin: true,
		} as SiteBuilderToolContext);
		const args = { ...expectedValues, enabled: true };
		const unavailable = {
			isError: true,
			content: [
				{ type: "text", text: expect.stringMatching(/^\[UNAVAILABLE\]/) },
			],
		};
		try {
			await expect(
				setActivation!({ ...args, expectedVersion: 2 }),
			).resolves.toMatchObject({
				isError: true,
				content: [
					{ type: "text", text: expect.stringMatching(/^\[CONFLICT\]/) },
				],
			});
			vi.spyOn(bucket, "get").mockRejectedValueOnce(
				new Error("R2 unavailable"),
			);
			await expect(setActivation!(args)).resolves.toMatchObject(unavailable);
			beforeNextBatch(() => {
				throw new Error("D1 unavailable");
			});
			await expect(setActivation!(args)).resolves.toMatchObject(unavailable);
			expect(markerOf(sqlite) ?? null).toBeNull();
		} finally {
			sqlite.close();
		}
	});

	it("reads the exact active bundle capability and CAS enables and disables without losing config", async () => {
		const { db, bucket, expected, readConfig } =
			await createPostgresHumanAuthFixture();
		await expect(
			inspectCmsHumanAuthActivation(db, bucket, "ACME"),
		).resolves.toMatchObject({
			status: "ready",
			siteId: "site-acme",
			tenantId: "tenant-editorial",
			activeVersion: 1,
			activeBundleEtag: "etag-1",
			humanAssertionBundleEtag: null,
			compatible: true,
		});
		const enabled = await setCmsHumanAuthActivation(db, bucket, {
			...expected,
			enabled: true,
		});
		expect(enabled.humanAssertionBundleEtag).toBe("etag-1");
		expect(await readConfig()).toEqual({
			blog: {
				authDescopeTenantId: "tenant-editorial",
				defaultLocale: "de",
				humanAssertionBundleEtag: "etag-1",
			},
			branding: { name: "Acme" },
		});
		await expect(
			setCmsHumanAuthActivation(db, bucket, { ...expected, enabled: true }),
		).rejects.toThrow("CAS conflict");
		const disabled = await setCmsHumanAuthActivation(db, bucket, {
			...expected,
			expectedCurrentMarker: "etag-1",
			enabled: false,
		});
		expect(disabled.humanAssertionBundleEtag).toBeNull();
		expect(await readConfig()).toEqual({
			blog: { authDescopeTenantId: "tenant-editorial", defaultLocale: "de" },
			branding: { name: "Acme" },
		});
	});

	it("fails closed when the packed module inventory differs from the catalog", async () => {
		const { db, bucket, objects, expected } =
			await createPostgresHumanAuthFixture();
		writePack(objects, "acme/v1/", {
			mainModule: "entry.mjs",
			modules: { "entry.mjs": { js: "" } },
		});
		await expect(
			inspectCmsHumanAuthActivation(db, bucket, "acme"),
		).resolves.toMatchObject({
			status: "unavailable",
			reason: "bundle_capability_unreadable",
		});
		await expect(
			setCmsHumanAuthActivation(db, bucket, { ...expected, enabled: true }),
		).rejects.toThrow("bundle_capability_unreadable");
	});

	it.each([
		{
			case: "an oversized shared chunk",
			module: "chunks/middleware_current.mjs",
			source: () => " ".repeat(2 * 1024 * 1024 + 1) + emittedHumanAuthChunk,
		},
		{
			case: "inert signature strings",
			module: "virtual_astro_middleware.mjs",
			source: () =>
				`const dead = ["function authenticateHumanAssertion(", "X-Tedix-CMS-Human-Assertion", "CMS_HUMAN_AUTH_KEY", "CMS_HUMAN_AUTH_SITE_ID", "CMS_HUMAN_AUTH_BUNDLE_ETAG", "crypto.subtle.verify(", "payload.siteId", "payload.bundleEtag", "payload.tenantId", "payload.method", "payload.path", 'authProvider: "tedix-cms-human"'];
				export async function authenticate() { return null; }`,
		},
		{
			case: "duplicate verifier anchors",
			module: "virtual_astro_middleware.mjs",
			source: () =>
				`${emittedHumanAuthRoot}\n/* async function authenticateHumanAssertion( */`,
		},
	])("rejects activation with $case", async ({ module, source }) => {
		const { db, bucket, objects, expected, readConfig } =
			await createPostgresHumanAuthFixture();
		setModule(objects, `acme/v1/${module}`, source());
		await expect(
			setCmsHumanAuthActivation(db, bucket, { ...expected, enabled: true }),
		).rejects.toThrow("human_auth_module_incompatible");
		expect((await readConfig())?.blog.humanAssertionBundleEtag).toBeUndefined();
	});

	it("replaces a stale marker only after verifying the new active bundle", async () => {
		const { db, engine, bucket, expected, seed, setMarker } =
			await createPostgresHumanAuthFixture();
		await setMarker();
		await engine.exec(
			"UPDATE tenant_bundles SET is_active = false WHERE version = 1",
		);
		await seed(2, true, "1.0.1", humanAuthModules());
		await expect(
			inspectCmsHumanAuthActivation(db, bucket, "acme"),
		).resolves.toMatchObject({
			status: "unavailable",
			reason: "stale_activation_marker",
			compatible: true,
			activeVersion: 2,
			activeBundleEtag: "etag-2",
			humanAssertionBundleEtag: "etag-1",
		});
		const next = {
			...expected,
			expectedVersion: 2,
			expectedBundleEtag: "etag-2",
			expectedCurrentMarker: "etag-1",
		};
		await expect(
			setCmsHumanAuthActivation(db, bucket, { ...next, enabled: true }),
		).resolves.toMatchObject({
			status: "ready",
			activeVersion: 2,
			humanAssertionBundleEtag: "etag-2",
		});
	});

	it("revokes an exact marker when the compiled verifier is broken", async () => {
		const { db, bucket, objects, expected, setMarker, readConfig } =
			await createPostgresHumanAuthFixture();
		await setMarker();
		setModule(
			objects,
			"acme/v1/virtual_astro_middleware.mjs",
			"old auth middleware",
		);
		const current = {
			...expected,
			expectedCurrentMarker: "etag-1",
			enabled: false,
		};
		await expect(
			setCmsHumanAuthActivation(db, bucket, {
				...current,
				expectedCurrentMarker: null,
			}),
		).rejects.toThrow("CAS conflict");
		await expect(
			setCmsHumanAuthActivation(db, bucket, current),
		).resolves.toMatchObject({
			status: "unavailable",
			reason: "human_auth_module_incompatible",
			humanAssertionBundleEtag: null,
		});
		expect((await readConfig())?.blog.humanAssertionBundleEtag).toBeUndefined();
	});

	it("rejects missing or duplicate active bundles, and paused or retired sites", async () => {
		const { db, sqlite, bucket, expected } = createD1HumanAuthFixture();
		try {
			sqlite.exec("UPDATE tenant_bundles SET is_active = 0");
			await expect(
				inspectCmsHumanAuthActivation(db, bucket, "acme"),
			).resolves.toMatchObject({
				status: "unavailable",
				reason: "active_bundle_missing_or_ambiguous",
			});
			sqlite.exec("UPDATE tenant_bundles SET is_active = 1");
			seedBundle(sqlite, 2, true);
			await expect(
				inspectCmsHumanAuthActivation(db, bucket, "acme"),
			).resolves.toMatchObject({
				status: "unavailable",
				reason: "active_bundle_missing_or_ambiguous",
			});
			sqlite.exec("UPDATE tenant_bundles SET is_active = 0 WHERE version = 2");
			sqlite.exec("UPDATE cms_sites SET status = 'paused'");
			await expect(
				setCmsHumanAuthActivation(db, bucket, { ...expected, enabled: true }),
			).rejects.toThrow("site_inactive_or_retired");
			sqlite.exec("UPDATE cms_sites SET status = 'active'");
			sqlite.exec(
				'UPDATE organizations SET metadata = \'{"retiredAt":"now"}\'',
			);
			await expect(
				inspectCmsHumanAuthActivation(db, bucket, "acme"),
			).resolves.toMatchObject({
				status: "unavailable",
				reason: "site_inactive_or_retired",
			});
		} finally {
			sqlite.close();
		}
	});

	it.each([null, "etag-1"])(
		"rejects an active bundle swap after inspection with marker %s",
		async (marker) => {
			const { db, engine, bucket, expected, seed, setMarker, readConfig } =
				await createPostgresHumanAuthFixture();
			if (marker) await setMarker();
			const racingBucket = {
				...bucket,
				get: vi.fn(bucket.get).mockImplementationOnce(async (key) => {
					const response = await bucket.get(key);
					await engine.exec(
						"UPDATE tenant_bundles SET is_active = false WHERE version = 1",
					);
					await seed(2, true);
					return response;
				}),
			} as R2Bucket;
			await expect(
				setCmsHumanAuthActivation(db, racingBucket, {
					...expected,
					expectedCurrentMarker: marker,
					enabled: true,
				}),
			).rejects.toThrow("CAS conflict");
			expect((await readConfig())?.blog.humanAssertionBundleEtag ?? null).toBe(
				marker,
			);
		},
	);
});

describe("CMS tenant selection", () => {
	it("uses fresh site, owner, and unique active bundle authority for human access", async () => {
		const { db, sqlite } = createD1Fixture();
		sqlite.exec(`CREATE TABLE organizations (id TEXT, descope_tenant_id TEXT, metadata TEXT);
			CREATE TABLE cms_sites (id TEXT, organization_id TEXT, slug TEXT, status TEXT, config TEXT);
			INSERT INTO organizations VALUES ('org-one', 'tenant-owner', '{}');
			INSERT INTO cms_sites VALUES ('site-one', 'org-one', 'acme', 'active',
			  '{"blog":{"humanAssertionBundleEtag":"etag-1"}}');`);
		try {
			await expect(getCmsHumanSiteAuthority(db, "ACME")).resolves.toBeNull();
			seedBundle(sqlite, 1, true);
			await expect(getCmsHumanSiteAuthority(db, "ACME")).resolves.toEqual({
				siteId: "site-one",
				tenantId: "tenant-owner",
				activeBundleEtag: "etag-1",
				humanAssertionBundleEtag: "etag-1",
			});
			sqlite.exec(`UPDATE cms_sites SET config =
				'{"blog":{"authDescopeTenantId":"tenant-editorial","humanAssertionBundleEtag":"etag-1"}}'`);
			await expect(getCmsHumanSiteAuthority(db, "acme")).resolves.toMatchObject(
				{
					tenantId: "tenant-editorial",
				},
			);
			seedBundle(sqlite, 2, true);
			await expect(getCmsHumanSiteAuthority(db, "acme")).resolves.toBeNull();
			sqlite.exec("UPDATE tenant_bundles SET is_active = 0 WHERE version = 2");
			sqlite.exec("UPDATE cms_sites SET status = 'paused'");
			await expect(getCmsHumanSiteAuthority(db, "acme")).resolves.toBeNull();
			sqlite.exec("UPDATE cms_sites SET status = 'active'");
			sqlite.exec(
				`UPDATE organizations SET metadata = '{"retiredAt":"2026-09-29"}'`,
			);
			await expect(getCmsHumanSiteAuthority(db, "acme")).resolves.toBeNull();
		} finally {
			sqlite.close();
		}
	});
	it("resolves a second site through its owning organization and excludes paused or retired sites", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.exec(`
				INSERT INTO organizations (id, name, slug)
				VALUES ('org-example', 'Example', 'example');
				INSERT INTO cms_sites (id, organization_id, slug, name, status, canonical_url, template_slug, created_at, updated_at)
				VALUES ('site-landing', 'org-example', 'example-landing', 'Landing', 'active',
				        'https://landing.example.test', 'marketing', '2026-01-01', '2026-01-01');
			`);
			await expect(
				getCmsTemplateSelection(db, "Example-Landing"),
			).resolves.toEqual({
				organizationId: "org-example",
				blogTemplateSlug: "marketing",
				metaTemplateSlug: null,
			});
			await expect(getCmsTemplateSelection(db, "example")).resolves.toBeNull();
			await engine.exec("UPDATE cms_sites SET status = 'paused'");
			await expect(
				getCmsTemplateSelection(db, "example-landing"),
			).resolves.toBeNull();
			await engine.exec(
				`UPDATE cms_sites SET status = 'active'; UPDATE organizations SET metadata = '{"retiredAt":"2026-09-20"}'`,
			);
			await expect(
				getCmsTemplateSelection(db, "example-landing"),
			).resolves.toBeNull();
		} finally {
			await close();
		}
	});
});

describe("CMS site deployment overview", () => {
	it("returns only the selected site's active bundle and preserves legacy null provenance", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		const bucket = {} as R2Bucket;
		try {
			await engine.exec(`
				INSERT INTO organizations (id, name, slug) VALUES ('org-acme', 'Acme', 'acme'), ('org-other', 'Other', 'other');
				INSERT INTO cms_sites (id, organization_id, slug, name, status, canonical_url, template_slug, created_at, updated_at)
				VALUES ('site-acme', 'org-acme', 'acme', 'Acme', 'active', 'https://acme.example', 'marketing', '2026-01-01', '2026-01-01'),
				       ('site-other', 'org-other', 'other', 'Other', 'active', 'https://other.example', 'tedix', '2026-01-01', '2026-01-01');
			`);
			await engine.query(
				`INSERT INTO tenant_bundles
				 (id, slug, version, r2_prefix, main_module, etag, modules_json, is_active, source_revision, deployed_at, deployed_by)
				 VALUES ('bundle-1','acme',1,'acme/v1/','entry.mjs','etag-1','["entry.mjs"]',false,NULL,'2026-01-01','operator'),
				        ('bundle-2','acme',2,'acme/v2/','entry.mjs','etag-2','["entry.mjs"]',true,$1,'2026-01-02','operator'),
				        ('bundle-3','other',3,'other/v3/','entry.mjs','etag-3','["entry.mjs"]',true,NULL,'2026-01-03','operator')`,
				[`artifacts-commit:${"a".repeat(40)}`],
			);
			await expect(getCmsSiteDeployment(db, bucket, "acme")).resolves.toEqual({
				templateSlug: "marketing",
				publicUrl: "https://acme.example",
				activeBundleVersion: 2,
				sourceRevision: {
					kind: "artifacts_commit",
					value: "a".repeat(40),
				},
			});
			await engine.exec(
				"UPDATE tenant_bundles SET source_revision = NULL WHERE slug = 'acme' AND version = 2",
			);
			await expect(
				getCmsSiteDeployment(db, bucket, "acme"),
			).resolves.toMatchObject({
				activeBundleVersion: 2,
				sourceRevision: null,
			});
			await expect(
				getCmsSiteDeployment(db, bucket, "missing"),
			).resolves.toBeNull();
		} finally {
			await close();
		}
	});
});

describe("CMS tenant bundle activation CAS", () => {
	it.each<{ reason: string; version: string; modules: Record<string, string> }>(
		[
			{
				reason: "compiled dialect",
				version: "1.0.1",
				modules: {
					"chunks/dialect_test.mjs":
						"const stub = binding.get(binding.idFromName('acme')); return stub.query(sql);",
				},
			},
			{ reason: "compiled Emdash 0.38.0", version: "0.38.0", modules: {} },
			{
				reason: "compiled Emdash version is missing or ambiguous",
				version: "1.0.1",
				modules: {
					"chunks/version-test.mjs":
						'var VERSION = "0.42.0"; var VERSION = "0.38.0";',
				},
			},
		],
	)(
		"refuses rollback to an incompatible bundle ($reason)",
		async ({ reason, version, modules }) => {
			const { db, bucket, seed, active } = await createPostgresBundleFixture();
			await seed(4, false, version, modules);
			await seed(5, true);
			await expect(
				activateTenantBundleVersion(
					{ platformDb: db, bundlesBucket: bucket },
					"acme",
					4,
				),
			).resolves.toMatchObject({
				success: false,
				error: expect.stringContaining(reason),
			});
			await expect(
				rollbackCmsTenantBundle(db, bucket, {
					site: { siteId: "site-acme", slug: "acme", restoreEpoch: 0 },
					failedVersion: 5,
					previousVersion: 4,
				}),
			).resolves.toMatchObject({
				rolledBack: false,
				error: expect.stringContaining(reason),
			});
			expect(await active()).toEqual([5]);
		},
	);

	it("reads the release version beside Emdash 1.5's site-settings version chunk", async () => {
		const { db, bucket, seed, active } = await createPostgresBundleFixture();
		await seed(5, true);
		await seed(4, false, "1.5.0", {
			"chunks/version-settings.mjs":
				"function normalizeSiteSettingsVersion(input) { return input; }",
		});

		await expect(
			activateTenantBundleVersion(
				{ platformDb: db, bundlesBucket: bucket },
				"acme",
				4,
			),
		).resolves.toEqual({ success: true, humanAuthority: "unchanged" });
		expect(await active()).toEqual([4]);
	});

	it("refuses a missing compiled module before changing the active bundle", async () => {
		const { db, bucket, objects, seed, active } =
			await createPostgresBundleFixture();
		await seed(4, false);
		await seed(5, true);
		const bundle = unpack(objects, "acme/v4/");
		delete bundle.modules["chunks/config_test.mjs"];
		writePack(objects, "acme/v4/", bundle);

		const result = await activateTenantBundleVersion(
			{ platformDb: db, bundlesBucket: bucket },
			"acme",
			4,
		);
		expect(result).toMatchObject({
			success: false,
			error: expect.stringContaining(
				"compressed bundle does not match the catalog",
			),
		});
		expect(await active()).toEqual([5]);
	});

	it.each([
		{
			state: "a closed restore fence",
			sql: "INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id) VALUES ('site-acme', 'acme', 'g1', 'c1')",
		},
		{
			state: "a newer restore epoch after fence release",
			sql: "UPDATE cms_sites SET restore_epoch = 1 WHERE id = 'site-acme'",
		},
	])(
		"blocks health rollback before bundle inspection with $state",
		async ({ sql }) => {
			const { db, engine, bucket, seed, active } =
				await createPostgresBundleFixture();
			const readBundle = vi.spyOn(bucket, "get");
			await seed(4, false);
			await seed(5, true);
			await engine.exec(sql);
			await expect(
				rollbackCmsTenantBundle(db, bucket, {
					site: { siteId: "site-acme", slug: "acme", restoreEpoch: 0 },
					failedVersion: 5,
					previousVersion: 4,
				}),
			).rejects.toThrow("permit denied");
			expect(readBundle).not.toHaveBeenCalled();
			expect(await active()).toEqual([5]);
			expect(
				(await engine.query("SELECT id FROM cms_restore_permits")).rows,
			).toEqual([]);
		},
	);

	it("does not let a stale health rollback replace a newer deployment", async () => {
		const { db, bucket, seed, active } = await createPostgresBundleFixture();
		await seed(4, false);
		await seed(5, false);
		await seed(6, true);

		await expect(
			rollbackCmsTenantBundle(db, bucket, {
				site: { siteId: "site-acme", slug: "acme", restoreEpoch: 0 },
				failedVersion: 5,
				previousVersion: 4,
			}),
		).resolves.toEqual({ rolledBack: false });
		expect(await active()).toEqual([6]);
	});

	it("keeps the current bundle active when the predecessor is missing", async () => {
		const { db, bucket, seed, active } = await createPostgresBundleFixture();
		await seed(5, true);

		await expect(
			rollbackCmsTenantBundle(db, bucket, {
				site: { siteId: "site-acme", slug: "acme", restoreEpoch: 0 },
				failedVersion: 5,
				previousVersion: 4,
			}),
		).resolves.toMatchObject({ rolledBack: false });
		expect(await active()).toEqual([5]);
	});

	it("publishes one readable pack and reuses its reserved generation on retry", async () => {
		const { db, bucket, objects, puts, active } =
			await createPostgresBundleFixture();
		const upload = {
			...bundleUpload,
			deployedBy: "cms-deploy-acme-v1",
			version: 1,
			expectedActiveVersion: null,
		};

		const bindings = { bundlesBucket: bucket, platformDb: db };
		const first = await uploadTenantBundle(bindings, upload);
		expect(first.version).toBe(1);
		expect(unpack(objects, "acme/v1/")).toEqual({
			mainModule: "entry.mjs",
			modules: {
				"entry.mjs": { js: "export default { fetch() {} }" },
				"chunks/version-test.mjs": { js: 'var VERSION = "1.0.1";' },
			},
		});
		await expect(uploadTenantBundle(bindings, upload)).resolves.toEqual(first);
		expect(puts).toEqual(["acme/v1/__tedix_packed_bundle.json.gz"]);
		expect(await active()).toEqual([1]);
	});

	it.each([
		{
			error: "compiled Emdash 0.38.0",
			override: {
				files: {
					...bundleFiles,
					"chunks/version-test.mjs": new TextEncoder().encode(
						'var VERSION = "0.38.0";',
					),
				},
			},
		},
		{
			error: "missing content for chunks/missing.mjs",
			override: {
				files: {
					...bundleFiles,
					"chunks/missing.mjs": undefined as unknown as Uint8Array,
				},
			},
		},
		{
			error: "full 40-character Git SHA-1",
			override: {
				sourceRevision: { kind: "artifacts_commit" as const, value: "257f827" },
			},
		},
	])(
		"rejects invalid uploads before reservation or R2 writes ($error)",
		async ({ error, override }) => {
			const { db, engine, bucket, puts } = await createPostgresBundleFixture();
			await expect(
				uploadTenantBundle(
					{ bundlesBucket: bucket, platformDb: db },
					{ ...bundleUpload, ...override },
				),
			).rejects.toThrow(error);
			expect(
				(
					await engine.query<{ count: number }>(
						"SELECT count(*)::int AS count FROM tenant_bundles",
					)
				).rows,
			).toEqual([{ count: 0 }]);
			expect(puts).toEqual([]);
		},
	);

	it.each([null, 1])(
		"waits for the compressed upload and preserves predecessor %s if it fails",
		async (predecessor) => {
			const { db, seed, active } = await createPostgresBundleFixture();
			const expected = predecessor === null ? [] : [predecessor];
			if (predecessor !== null) await seed(predecessor, true);
			let rejectUpload!: (reason: Error) => void;
			let markStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			const puts: string[] = [];
			const bucket = {
				put(key: string) {
					puts.push(key);
					markStarted();
					return new Promise<void>((_resolve, reject) => {
						rejectUpload = reject;
					});
				},
			} as unknown as R2Bucket;
			const publication = uploadTenantBundle(
				{ bundlesBucket: bucket, platformDb: db },
				{
					...bundleUpload,
					version: 2,
					expectedActiveVersion: predecessor,
				},
			);
			let settled = false;
			void publication.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			await started;
			expect(settled).toBe(false);
			expect(await active()).toEqual(expected);
			rejectUpload(new Error("compressed upload failed"));
			await expect(publication).rejects.toThrow("compressed upload failed");
			expect(await active()).toEqual(expected);
			expect(puts).toEqual(["acme/v2/__tedix_packed_bundle.json.gz"]);
		},
	);

	it("leaves a newer bundle active when publish loses its predecessor CAS", async () => {
		const { db, sqlite, beforeNextBatch } = createD1Fixture(true);
		const { bucket } = createBucket();
		seedBundle(sqlite, 1, true);
		beforeNextBatch(() => {
			sqlite
				.prepare("UPDATE tenant_bundles SET is_active = 0 WHERE slug = 'acme'")
				.run();
			seedBundle(sqlite, 3, true);
		});

		await expect(
			uploadTenantBundle(
				{ bundlesBucket: bucket, platformDb: db },
				{
					...bundleUpload,
					deployedBy: "cms-deploy-acme-v2",
					version: 2,
					expectedActiveVersion: 1,
				},
			),
		).rejects.toThrow("compare-and-swap");
		expect(activeVersions(sqlite)).toEqual([3]);
	});
});

function siteConfig(sqlite: DatabaseSync): Record<string, unknown> {
	const row = sqlite
		.prepare("SELECT config FROM cms_sites WHERE slug = 'acme'")
		.get() as { config: string };
	return JSON.parse(row.config) as Record<string, unknown>;
}

function markerOf(sqlite: DatabaseSync): unknown {
	return (siteConfig(sqlite).blog as Record<string, unknown>)
		.humanAssertionBundleEtag;
}

describe("CMS human authority carry-forward on bundle activation", () => {
	const baseConfig = JSON.stringify({
		blog: { defaultLocale: "de", humanAssertionBundleEtag: "etag-5" },
		branding: { name: "Acme" },
	});

	async function createCarryFixture(
		modules: Record<string, string>,
		config = baseConfig,
	) {
		const fixture = await createPostgresBundleFixture();
		await fixture.seed(4, false, "1.0.1", modules);
		await fixture.seed(5, true);
		await fixture.engine.query(
			"UPDATE cms_sites SET config = $1 WHERE slug = 'acme'",
			[config],
		);
		return fixture;
	}

	it.each<{ verifier: string; modules: Record<string, string> }>([
		{
			verifier: "drifted",
			modules: humanAuthModules(
				emittedHumanAuthChunk.replace(
					"X-Tedix-CMS-Human-Assertion",
					"X-Drifted-Assertion",
				),
			),
		},
		{ verifier: "missing", modules: {} },
	])(
		"leaves the marker on the old etag when the verifier is $verifier",
		async ({ modules }) => {
			const { db, bucket, active, readConfig } =
				await createCarryFixture(modules);
			await expect(
				activateTenantBundleVersion(
					{ platformDb: db, bundlesBucket: bucket },
					"acme",
					4,
				),
			).resolves.toEqual({ success: true, humanAuthority: "needs_review" });
			expect(await active()).toEqual([4]);
			expect((await readConfig())?.blog.humanAssertionBundleEtag).toBe(
				"etag-5",
			);
		},
	);

	it("does not mint a marker when the site never had one", async () => {
		const { db, bucket, readConfig } = await createCarryFixture(
			humanAuthModules(),
			JSON.stringify({ blog: { defaultLocale: "de" } }),
		);

		await expect(
			activateTenantBundleVersion(
				{ platformDb: db, bundlesBucket: bucket },
				"acme",
				4,
			),
		).resolves.toEqual({ success: true, humanAuthority: "unchanged" });
		expect(await readConfig()).toEqual({ blog: { defaultLocale: "de" } });
	});

	it("leaves an already-stale marker untouched", async () => {
		const { db, bucket, readConfig } = await createCarryFixture(
			humanAuthModules(),
			JSON.stringify({
				blog: { defaultLocale: "de", humanAssertionBundleEtag: "etag-3" },
			}),
		);

		await expect(
			activateTenantBundleVersion(
				{ platformDb: db, bundlesBucket: bucket },
				"acme",
				4,
			),
		).resolves.toEqual({ success: true, humanAuthority: "unchanged" });
		expect((await readConfig())?.blog.humanAssertionBundleEtag).toBe("etag-3");
	});

	it("does not move the marker when the activation loses its CAS", async () => {
		const { db, sqlite, beforeNextBatch } = createD1Fixture(true);
		const { bucket, objects } = createBucket();
		seedBundle(sqlite, 4, false);
		seedBundle(sqlite, 5, true);
		sqlite
			.prepare("UPDATE cms_sites SET config = ? WHERE slug = 'acme'")
			.run(baseConfig);
		seedCompatibleBundle(sqlite, objects, 4, "1.0.1", humanAuthModules());
		beforeNextBatch(() => {
			seedBundle(sqlite, 6, false);
			sqlite.exec(
				"UPDATE tenant_bundles SET is_active = CASE version WHEN 5 THEN 0 WHEN 6 THEN 1 ELSE is_active END WHERE slug = 'acme'",
			);
		});

		const result = await activateTenantBundleVersion(
			{ platformDb: db, bundlesBucket: bucket },
			"acme",
			4,
		);

		expect(result.success).toBe(false);
		expect(activeVersions(sqlite)).toEqual([6]);
		expect(markerOf(sqlite)).toBe("etag-5");
	});
});

it.each(["bundle-retention:tick", "lease:v1:bundle-retention:tick"])(
	"retention permit %s blocks manual and automatic rollback until release",
	async (permitId) => {
		const { db, engine, bucket, seed, active } =
			await createPostgresBundleFixture();
		await seed(4, false, "0.41.0");
		await seed(5, true);
		await engine.query(
			"INSERT INTO cms_restore_permits (id,site_id,slug,kind) VALUES ($1,'site-acme','acme','scheduled')",
			[permitId],
		);
		expect(
			await activateTenantBundleVersion(
				{ platformDb: db, bundlesBucket: bucket },
				"acme",
				4,
			),
		).toMatchObject({ success: false });
		expect(await active()).toEqual([5]);
		await rollbackCmsTenantBundle(db, bucket, {
			site: { siteId: "site-acme", slug: "acme", restoreEpoch: 0 },
			failedVersion: 5,
			previousVersion: 4,
		});
		expect(await active()).toEqual([5]);
		await engine.query("DELETE FROM cms_restore_permits WHERE id = $1", [
			permitId,
		]);
		expect(
			await activateTenantBundleVersion(
				{ platformDb: db, bundlesBucket: bucket },
				"acme",
				4,
			),
		).toMatchObject({ success: true });
		expect(await active()).toEqual([4]);
	},
);

it.each(["bundle-retention:tick", "lease:v1:bundle-retention:tick"])(
	"retention permit %s prevents publication with and without a predecessor",
	async (permitId) => {
		for (const predecessor of [null, 1]) {
			const { db, engine, bucket, seed, active } =
				await createPostgresBundleFixture();
			if (predecessor !== null) await seed(predecessor, true);
			await engine.query(
				"INSERT INTO cms_restore_permits (id,site_id,slug,kind) VALUES ($1,'site-acme','acme','scheduled')",
				[permitId],
			);
			const upload = {
				...bundleUpload,
				version: 2,
				expectedActiveVersion: predecessor,
			};
			await expect(
				uploadTenantBundle({ bundlesBucket: bucket, platformDb: db }, upload),
			).rejects.toThrow("compare-and-swap");
			expect(await active()).toEqual(predecessor === null ? [] : [predecessor]);
			await engine.query("DELETE FROM cms_restore_permits WHERE id = $1", [
				permitId,
			]);
			await uploadTenantBundle(
				{ bundlesBucket: bucket, platformDb: db },
				upload,
			);
			expect(await active()).toEqual([2]);
		}
	},
);

it("preserves CMS publication, authority CAS and fenced rollback on Postgres", async () => {
	const pg = await createMigratedPostgres();
	const { bucket, objects } = createBucket();
	const create = vi
		.spyOn(coreClient, "createCoreStore")
		.mockResolvedValue({ db: pg.db, close: async () => {} });
	const env = {
		CORE_STORE: "postgres" as const,
	};
	const { exec } = pg.engine;
	try {
		const modules = {
			"entry.mjs": { js: "" },
			...Object.fromEntries(
				Object.entries(compatibleSources("1.0.1", humanAuthModules())).map(
					([name, js]) => [name, { js }],
				),
			),
		};
		for (const version of [1, 2]) {
			writePack(objects, `acme/v${version}/`, {
				mainModule: "entry.mjs",
				modules,
			});
		}
		await pg.engine.exec(
			"INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('org-acme', 'Acme', 'acme', 'tenant-acme')",
		);
		await pg.db.insert(coreClient.coreTable(pg.db, cmsSites)).values({
			id: "site-acme",
			organizationId: "org-acme",
			slug: "acme",
			name: "Acme",
			canonicalUrl: "https://acme.example",
			config: {
				blog: { defaultLocale: "de", humanAssertionBundleEtag: "etag-2" },
				branding: { name: "Acme" },
			},
		});
		await pg.db.insert(coreClient.coreTable(pg.db, tenantBundles)).values(
			[1, 2].map((version) => ({
				id: `bundle-${version}`,
				slug: "acme",
				version,
				r2Prefix: `acme/v${version}/`,
				mainModule: "entry.mjs",
				etag: `etag-${version}`,
				modulesJson: Object.keys(modules),
				isActive: version === 2,
				deployedAt: new Date(2026, 0, version).toISOString(),
				deployedBy: `job-${version}`,
			})),
		);
		await withCoreStore(env, async () => {
			const db = coreQueryDb(env);
			const bindings = { platformDb: db, bundlesBucket: bucket };
			const site = { siteId: "site-acme", slug: "acme", restoreEpoch: 0 };
			expect(await getCmsTemplateSelection(db, "ACME")).toMatchObject({
				organizationId: "org-acme",
				blogTemplateSlug: "tedix",
			});
			expect(await getCmsHumanSiteAuthority(db, "acme")).toMatchObject({
				tenantId: "tenant-acme",
				activeBundleEtag: "etag-2",
				humanAssertionBundleEtag: "etag-2",
			});
			expect(await getCmsHumanSiteAuthority(db, "other")).toBeNull();
			expect(await getCmsDeployAdmission(db, site)).toBeNull();
			expect(await reserveCmsDeployAdmission(db, site, null, "job-1")).toBe(
				true,
			);
			expect(await reserveCmsDeployAdmission(db, site, null, "job-2")).toBe(
				false,
			);
			expect(
				await reserveCmsDeployAdmission(
					db,
					{ ...site, restoreEpoch: 1 },
					"job-1",
					"job-2",
				),
			).toBe(false);
			expect(await getCmsDeployAdmission(db, site)).toBe("job-1");
			const expected = {
				slug: "acme",
				expectedSiteId: "site-acme",
				expectedTenantId: "tenant-acme",
				expectedVersion: 2,
				expectedBundleEtag: "etag-2",
				expectedCurrentMarker: "etag-2",
			};
			await expect(
				setCmsHumanAuthActivation(db, bucket, {
					...expected,
					expectedTenantId: "other",
					enabled: false,
				}),
			).rejects.toThrow("CAS conflict");
			await setCmsHumanAuthActivation(db, bucket, {
				...expected,
				enabled: false,
			});
			await setCmsHumanAuthActivation(db, bucket, {
				...expected,
				expectedCurrentMarker: null,
				enabled: true,
			});
			expect(await activateTenantBundleVersion(bindings, "acme", 1)).toEqual({
				success: true,
				humanAuthority: "carried",
			});
			expect(await getCmsHumanSiteAuthority(db, "acme")).toMatchObject({
				activeBundleEtag: "etag-1",
				humanAssertionBundleEtag: "etag-1",
			});
			expect(await getCmsAppMetadata(db, "acme")).toEqual({
				blog: { defaultLocale: "de", humanAssertionBundleEtag: "etag-1" },
				branding: { name: "Acme" },
				deployAdmission: "job-1",
			});
			expect(
				await rollbackCmsTenantBundle(db, bucket, {
					site,
					failedVersion: 1,
					previousVersion: 2,
				}),
			).toEqual({ rolledBack: true, humanAuthority: "carried" });
			await exec(
				"INSERT INTO cms_restore_permits (id,site_id,slug,kind) VALUES ('bundle-retention:held','site-acme','acme','scheduled')",
			);
			expect(
				(await activateTenantBundleVersion(bindings, "acme", 1)).success,
			).toBe(false);
			await exec(
				"DELETE FROM cms_restore_permits WHERE id='bundle-retention:held'",
			);
			const packed = unpack(objects, "acme/v1/");
			const files = Object.fromEntries(
				Object.entries(packed.modules).map(([name, source]) => [
					name,
					new TextEncoder().encode(source.js),
				]),
			);
			const published = await uploadTenantBundle(bindings, {
				...bundleUpload,
				files,
				deployedBy: "job-3",
			});
			expect(published).toMatchObject({
				version: 3,
				humanAuthority: "carried",
			});
			await expect(
				uploadTenantBundle(bindings, {
					...bundleUpload,
					files,
					version: 4,
					expectedActiveVersion: 2,
				}),
			).rejects.toThrow("compare-and-swap");
			const versions = await listTenantBundleVersions(bindings, "acme");
			expect(versions.filter((row) => row.isActive)).toMatchObject([
				{ version: 3, sourceRevision },
			]);
			expect(
				versions.find((row) => row.version === 1)?.sourceRevision,
			).toBeNull();
			expect(await getCmsSiteDeployment(db, bucket, "acme")).toMatchObject({
				activeBundleVersion: 3,
				sourceRevision,
			});
			expect(await listCmsFleetBundles(db)).toMatchObject([
				{
					slug: "acme",
					activeVersion: 3,
					latestVersion: 4,
					defaultLocale: "de",
				},
			]);
			expect(
				await uploadTenantBundle(bindings, {
					...bundleUpload,
					orgSlug: "fresh",
					files,
				}),
			).toMatchObject({ version: 1 });
			expect(
				(await listCmsFleetBundles(db, "acme")).map((row) => row.slug),
			).toEqual(["acme"]);
			// Failure after releasing the predecessor must roll back activation and marker together.
			await exec(
				pg
					? `CREATE FUNCTION reject_marker() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'marker unavailable'; END $$;
    CREATE TRIGGER reject_marker BEFORE UPDATE ON cms_sites FOR EACH ROW EXECUTE FUNCTION reject_marker();`
					: "CREATE TRIGGER reject_marker BEFORE UPDATE ON cms_sites BEGIN SELECT RAISE(ABORT,'marker unavailable'); END",
			);
			await expect(
				activateTenantBundleVersion(bindings, "acme", 1),
			).rejects.toThrow();
			expect(
				(await listTenantBundleVersions(bindings, "acme"))
					.filter((row) => row.isActive)
					.map((row) => row.version),
			).toEqual([3]);
			expect(await getCmsHumanSiteAuthority(db, "acme")).toMatchObject({
				activeBundleEtag: published.etag,
				humanAssertionBundleEtag: published.etag,
			});
			await expect(
				rollbackCmsTenantBundle(db, bucket, {
					site: { ...site, restoreEpoch: 1 },
					failedVersion: 3,
					previousVersion: 1,
				}),
			).rejects.toThrow("permit denied");
		});
	} finally {
		create.mockRestore();
		await pg.close();
	}
});
