/**
 * CMS bundle publication and activation.
 *
 * Tenant bundles live in R2 and are activated through platform tenant_bundles
 * rows for apps/cms-runtime Worker Loader. Tenant content uses EmDashDB Durable
 * Object SQLite; the core store tracks bundle publication metadata.
 *
 * See docs/engineering/emdash/cms.md for storage ownership.
 */

import {
	readCmsBundleModule,
	compressCmsBundle,
	COMPRESSED_CMS_BUNDLE_KEY,
} from "./cms-bundle";
import {
	activateCmsBundle,
	getCmsBundle,
	listCmsBundleVersions,
	readCmsBundleGeneration,
	replaceCmsBundleSourceRevision,
	reserveCmsBundle,
} from "@tedix/db/queries/cms-control-plane/bundles";
import {
	cmsQueryDb,
	type CmsDatabase,
} from "@tedix/db/queries/cms-control-plane/client";
import type { CmsBundlesBindings } from "./cms-bundle-bindings";
import {
	isSupportedCompiledEmdashVersion,
	readCompiledEmdashVersion,
	verifyTenantBundleDirectDo,
} from "./cms-bundle-verification";
import {
	CMS_HUMAN_AUTH_CHUNK_MAX_BYTES,
	CMS_HUMAN_AUTH_MODULE,
	CMS_HUMAN_AUTH_MODULE_MAX_BYTES,
	type CmsHumanAuthorityCarry,
	planCmsHumanAuthorityCarry,
	resolveCmsHumanAuthorityCarry,
} from "./cms-human-auth";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export interface TenantBundleUpload {
	orgSlug: string;
	mainModule: string;
	files: Record<string, Uint8Array | ArrayBuffer>;
	summary?: string;
	deployedBy?: string;
	/** Reserved at workflow admission so retries publish one generation. */
	version?: number;
	/** Active version observed when `version` was reserved; null for first deploy. */
	expectedActiveVersion?: number | null;
	/** Immutable identity of the editable source used to build this bundle. */
	sourceRevision: TenantBundleSourceRevision;
}

export type TenantBundleSourceRevision =
	| { kind: "artifacts_commit"; value: string }
	| { kind: "editable_source_digest"; value: string };

export interface TenantBundleResult {
	slug: string;
	version: number;
	etag: string;
	r2Prefix: string;
	mainModule: string;
	modules: string[];
	deployedAt: string;
	sourceRevision: TenantBundleSourceRevision;
	humanAuthority: CmsHumanAuthorityCarry;
}

const ARTIFACTS_COMMIT_PATTERN = /^[a-f0-9]{40}$/i;
const EDITABLE_SOURCE_DIGEST_PATTERN = /^[a-f0-9]{64}$/i;

function serializeSourceRevision(source: TenantBundleSourceRevision): string {
	if (!source || typeof source.value !== "string") {
		throw new Error("Invalid CMS bundle source revision");
	}
	const value = source.value.trim().toLowerCase();
	if (source.kind === "artifacts_commit") {
		if (!ARTIFACTS_COMMIT_PATTERN.test(value)) {
			throw new Error(
				"Invalid CMS Artifacts source commit: expected a full 40-character Git SHA-1",
			);
		}
		return `artifacts-commit:${value}`;
	}
	if (source.kind !== "editable_source_digest") {
		throw new Error("Invalid CMS bundle source revision kind");
	}
	if (!EDITABLE_SOURCE_DIGEST_PATTERN.test(value)) {
		throw new Error(
			"Invalid CMS editable-source digest: expected a 64-character SHA-256",
		);
	}
	return `editable-sha256:${value}`;
}

function parseSourceRevision(
	value: string | null,
): TenantBundleSourceRevision | null {
	if (!value) return null;
	const [prefix, revision, ...rest] = value.split(":");
	if (rest.length > 0 || !revision) return null;
	if (
		prefix === "artifacts-commit" &&
		ARTIFACTS_COMMIT_PATTERN.test(revision)
	) {
		return { kind: "artifacts_commit", value: revision.toLowerCase() };
	}
	if (
		prefix === "editable-sha256" &&
		EDITABLE_SOURCE_DIGEST_PATTERN.test(revision)
	) {
		return { kind: "editable_source_digest", value: revision.toLowerCase() };
	}
	return null;
}

function asArrayBuffer(content: Uint8Array | ArrayBuffer): ArrayBuffer {
	if (content instanceof ArrayBuffer) return content;
	return content.buffer.slice(
		content.byteOffset,
		content.byteOffset + content.byteLength,
	) as ArrayBuffer;
}

export async function computeBundleEtag(
	files: Record<string, Uint8Array | ArrayBuffer>,
): Promise<string> {
	const parts: string[] = [];
	const sortedPaths = Object.keys(files).sort();
	for (const path of sortedPaths) {
		const content = files[path];
		if (!content) continue;
		const buf = asArrayBuffer(content);
		parts.push(`${path}:${await sha256Hex(buf)}`);
	}
	return sha256Hex(parts.join("\n"));
}

function uuid(): string {
	return crypto.randomUUID();
}

interface TenantBundleGeneration {
	activeVersion: number | null;
	activeEtag: string | null;
	activeCount: number;
	nextVersion: number;
}

async function readTenantBundleGeneration(
	db: CmsDatabase,
	slug: string,
): Promise<TenantBundleGeneration> {
	return readCmsBundleGeneration(cmsQueryDb(db), slug);
}

function assertBundleVersion(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`Invalid ${label}: ${value}`);
	}
}

/**
 * Reserve a tenant bundle generation, upload it to R2, and activate it only
 * if the predecessor observed at admission is still active.
 */
export async function uploadTenantBundle(
	bindings: CmsBundlesBindings,
	upload: TenantBundleUpload,
): Promise<TenantBundleResult> {
	const { orgSlug, mainModule, files, summary, deployedBy } = upload;

	const modules = Object.keys(files).sort();
	if (!modules.includes(mainModule)) {
		throw new Error(`mainModule "${mainModule}" not present in bundle files`);
	}
	// Validate all inputs before any R2 PUT can start. A missing late module
	// must not leave earlier module uploads running after this function throws.
	for (const path of modules) {
		if (!files[path]) throw new Error(`missing content for ${path}`);
	}
	const compiledVersion = await readCompiledEmdashVersion(
		modules,
		async (module) => new TextDecoder().decode(files[module]),
	);
	if (!isSupportedCompiledEmdashVersion(compiledVersion))
		throw new Error(
			`compiled Emdash ${compiledVersion} is no longer supported`,
		);
	const sourceRevision = serializeSourceRevision(upload.sourceRevision);
	const normalizedSourceRevision = parseSourceRevision(sourceRevision);
	if (!normalizedSourceRevision) {
		throw new Error("Invalid CMS bundle source revision");
	}

	const etag = await computeBundleEtag(files);

	const generation = await readTenantBundleGeneration(
		bindings.platformDb,
		orgSlug,
	);
	if (generation.activeCount > 1) {
		throw new Error(`CMS tenant ${orgSlug} has multiple active bundles`);
	}
	if (
		(upload.version === undefined) !==
		(upload.expectedActiveVersion === undefined)
	) {
		throw new Error(
			"CMS bundle version and expected active version must be provided together",
		);
	}
	const version = upload.version ?? generation.nextVersion;
	const expectedActiveVersion =
		upload.version === undefined
			? generation.activeVersion
			: (upload.expectedActiveVersion ?? null);
	assertBundleVersion(version, "CMS bundle version");
	if (expectedActiveVersion !== null) {
		assertBundleVersion(
			expectedActiveVersion,
			"expected active CMS bundle version",
		);
	}
	const r2Prefix = `${orgSlug}/v${version}/`;
	const deployedAt = new Date().toISOString();
	const modulesJson = JSON.stringify(modules);
	const reservationId = uuid();

	// Reserve the version before writing R2 so competing publishers cannot
	// overwrite the same immutable prefix with different bytes.
	const db = cmsQueryDb(bindings.platformDb);
	await reserveCmsBundle(db, {
		id: reservationId,
		slug: orgSlug,
		version,
		r2Prefix,
		mainModule,
		etag,
		modulesJson: modules,
		sourceRevision,
		isActive: false,
		deployedAt,
		deployedBy: deployedBy ?? null,
		summary: summary ?? null,
	});
	const stored = await getCmsBundle(db, orgSlug, version);
	const reserved =
		stored && stored.deployedBy === (deployedBy ?? null)
			? { ...stored, modulesJson: JSON.stringify(stored.modulesJson) }
			: null;
	if (
		!reserved ||
		reserved.r2Prefix !== r2Prefix ||
		reserved.mainModule !== mainModule ||
		reserved.etag !== etag ||
		reserved.modulesJson !== modulesJson ||
		reserved.sourceRevision !== sourceRevision
	) {
		throw new Error(
			`CMS bundle version ${version} for ${orgSlug} is already reserved by another deploy`,
		);
	}
	if (reserved.isActive) {
		return {
			slug: orgSlug,
			version,
			etag,
			r2Prefix,
			mainModule,
			modules,
			deployedAt: reserved.deployedAt,
			sourceRevision: normalizedSourceRevision,
			humanAuthority: "unchanged",
		};
	}

	// Publish the single immutable runtime object before activating its core-store row.
	const compressed = await compressCmsBundle(
		mainModule,
		modules,
		async (path) => new TextDecoder().decode(files[path]!),
	);
	await bindings.bundlesBucket.put(
		`${r2Prefix}${COMPRESSED_CMS_BUNDLE_KEY}`,
		compressed,
		{
			httpMetadata: {
				contentType: "application/gzip",
				cacheControl: "public, max-age=31536000, immutable",
			},
		},
	);

	// The marker follows a winning activation only when the new bundle carries
	// the reviewed verifier and the marker still names the captured predecessor.
	const humanAuthority = await planCmsHumanAuthorityCarry(bindings.platformDb, {
		slug: orgSlug,
		previousActiveEtag:
			expectedActiveVersion !== null &&
			generation.activeVersion === expectedActiveVersion
				? generation.activeEtag
				: null,
		targetEtag: etag,
		modules,
		readModule: async (module) =>
			files[module] &&
			files[module].byteLength <=
				(module === CMS_HUMAN_AUTH_MODULE
					? CMS_HUMAN_AUTH_MODULE_MAX_BYTES
					: CMS_HUMAN_AUTH_CHUNK_MAX_BYTES)
				? new TextDecoder().decode(files[module])
				: null,
	});
	const activation = await activateCmsBundle(db, {
		slug: orgSlug,
		targetId: reserved.id,
		expectedActiveVersion,
		carry: humanAuthority.carry,
	});
	if (!activation.activated)
		throw new Error(
			`CMS bundle ${orgSlug} v${version} lost the active-version compare-and-swap`,
		);
	const active = await readTenantBundleGeneration(bindings.platformDb, orgSlug);
	if (active.activeCount !== 1 || active.activeVersion !== version) {
		throw new Error(`CMS bundle ${orgSlug} v${version} is not uniquely active`);
	}

	return {
		slug: orgSlug,
		version,
		etag,
		r2Prefix,
		mainModule,
		modules,
		deployedAt,
		sourceRevision: normalizedSourceRevision,
		humanAuthority: resolveCmsHumanAuthorityCarry(
			humanAuthority,
			activation.carried,
		),
	};
}

/** Name the Artifacts commit that holds the exact source a version was built from. */
export async function recordTenantBundleSourceCommit(
	platformDb: CmsDatabase,
	input: {
		slug: string;
		version: number;
		etag: string;
		from: TenantBundleSourceRevision;
		commit: string;
	},
): Promise<void> {
	const { slug, version, etag } = input;
	const db = cmsQueryDb(platformDb);
	const to = serializeSourceRevision({
		kind: "artifacts_commit",
		value: input.commit,
	});
	await replaceCmsBundleSourceRevision(db, {
		slug,
		version,
		etag,
		from: serializeSourceRevision(input.from),
		to,
	});
	const stored = await getCmsBundle(db, slug, version);
	if (stored?.etag !== etag || stored.sourceRevision !== to)
		throw new Error(`CMS bundle v${version} for ${slug} changed its source`);
}

/**
 * Activate a previously-uploaded version (manual rollback) using the active
 * version observed immediately before activation as a compare-and-swap.
 */
export async function activateTenantBundleVersion(
	bindings: CmsBundlesBindings,
	slug: string,
	version: number,
): Promise<{
	success: boolean;
	error?: string;
	humanAuthority?: CmsHumanAuthorityCarry;
}> {
	const target = await verifyTenantBundleDirectDo(bindings, slug, version);
	if (
		!target.id ||
		!target.etag ||
		!target.r2Prefix ||
		!target.modules ||
		!target.bundle
	)
		return { success: false, error: target.error };
	const generation = await readTenantBundleGeneration(
		bindings.platformDb,
		slug,
	);
	if (generation.activeCount > 1) {
		return { success: false, error: `${slug} has multiple active bundles` };
	}
	if (generation.activeVersion === version)
		return { success: true, humanAuthority: "unchanged" };
	const { etag: targetEtag, bundle } = target;
	const humanAuthority = await planCmsHumanAuthorityCarry(bindings.platformDb, {
		slug,
		previousActiveEtag: generation.activeEtag,
		targetEtag,
		modules: target.modules,
		readModule: async (module) =>
			readCmsBundleModule(
				bundle,
				module,
				module === CMS_HUMAN_AUTH_MODULE
					? CMS_HUMAN_AUTH_MODULE_MAX_BYTES
					: CMS_HUMAN_AUTH_CHUNK_MAX_BYTES,
			),
	});
	const activation = await activateCmsBundle(cmsQueryDb(bindings.platformDb), {
		slug,
		targetId: target.id,
		expectedActiveVersion: generation.activeVersion,
		carry: humanAuthority.carry,
	});
	if (!activation.activated)
		return {
			success: false,
			error: `version ${version} lost a concurrent activation race for ${slug}`,
		};
	const active = await readTenantBundleGeneration(bindings.platformDb, slug);
	if (active.activeCount !== 1 || active.activeVersion !== version) {
		return {
			success: false,
			error: `version ${version} is not uniquely active for ${slug}`,
		};
	}
	return {
		success: true,
		humanAuthority: resolveCmsHumanAuthorityCarry(
			humanAuthority,
			activation.carried,
		),
	};
}

/**
 * List all bundle versions for an app, newest first.
 */
export async function listTenantBundleVersions(
	bindings: CmsBundlesBindings,
	slug: string,
): Promise<
	Array<{
		version: number;
		etag: string;
		isActive: boolean;
		deployedAt: string;
		summary: string | null;
		sourceRevision: TenantBundleSourceRevision | null;
	}>
> {
	const rows = await listCmsBundleVersions(
		cmsQueryDb(bindings.platformDb),
		slug,
	);
	return rows.map((r) => ({
		version: r.version,
		etag: r.etag,
		isActive: r.isActive,
		deployedAt: r.deployedAt,
		summary: r.summary,
		sourceRevision: parseSourceRevision(r.sourceRevision),
	}));
}
