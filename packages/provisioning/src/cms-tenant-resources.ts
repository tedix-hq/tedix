import { deleteCmsBundles } from "@tedix/db/queries/cms-control-plane/bundles";
import { cmsQueryDb } from "@tedix/db/queries/cms-control-plane/client";
import type { CmsBundlesBindings } from "./cms-bundle-bindings";

export interface CmsProvisioningConfig {
	accountId: string;
	apiToken: string;
	/** R2 jurisdiction of tenant media buckets, such as "eu"; unset for the default. */
	r2Jurisdiction?: string;
}

export interface CmsDeprovisionResult {
	success: boolean;
	slug: string;
	deletedR2: boolean;
	deletedBundles: boolean;
	errors: string[];
}

const CF_API = "https://api.cloudflare.com/client/v4";

async function cfFetch<T = unknown>(
	config: CmsProvisioningConfig,
	path: string,
	init?: RequestInit,
): Promise<{
	status: number;
	success: boolean;
	result: T;
	errors: Array<{ message: string }>;
}> {
	const res = await fetch(`${CF_API}${path}`, {
		...init,
		headers: {
			Authorization: `Bearer ${config.apiToken}`,
			"Content-Type": "application/json",
			// R2 only finds or creates a jurisdiction bucket when the request names it.
			...(config.r2Jurisdiction && path.includes("/r2/buckets")
				? { "cf-r2-jurisdiction": config.r2Jurisdiction }
				: {}),
			...(init?.headers as Record<string, string>),
		},
	});
	const body = (await res.json()) as {
		success: boolean;
		result: T;
		errors: Array<{ message: string }>;
	};
	return { ...body, status: res.status };
}

export interface CmsMediaBucketInspection {
	bucketName: string;
	exists: boolean;
}

export interface CmsMediaBucketProvisionResult extends CmsMediaBucketInspection {
	created: boolean;
}

/** The create request may have reached R2 even though its result was not observed. */
export class CmsMediaBucketCreateOutcomeUnknownError extends Error {
	constructor(cause: unknown) {
		super("R2 bucket creation outcome unknown", { cause });
		this.name = "CmsMediaBucketCreateOutcomeUnknownError";
	}
}

function cmsMediaBucketName(slug: string): string {
	return `tedix-cms-media-${slug}`;
}

/** Read the provider-owned state instead of inferring it from the CMS row. */
export async function inspectCmsMediaBucket(
	config: CmsProvisioningConfig,
	slug: string,
): Promise<CmsMediaBucketInspection> {
	const bucketName = cmsMediaBucketName(slug);
	const result = await cfFetch(
		config,
		`/accounts/${config.accountId}/r2/buckets/${encodeURIComponent(bucketName)}`,
	);
	if (result.success) return { bucketName, exists: true };
	if (result.status === 404) return { bucketName, exists: false };
	throw new Error(
		`R2 bucket inspection failed: ${result.errors.map((error) => error.message).join("; ") || `HTTP ${result.status}`}`,
	);
}

/** Idempotently create the media bucket required by one CMS tenant. */
export async function provisionCmsMediaBucket(
	config: CmsProvisioningConfig,
	slug: string,
): Promise<CmsMediaBucketProvisionResult> {
	const current = await inspectCmsMediaBucket(config, slug);
	if (current.exists) return { ...current, created: false };

	let created: Awaited<ReturnType<typeof cfFetch>>;
	try {
		created = await cfFetch(
			config,
			`/accounts/${config.accountId}/r2/buckets`,
			{
				method: "POST",
				body: JSON.stringify({ name: current.bucketName }),
			},
		);
	} catch (error) {
		throw new CmsMediaBucketCreateOutcomeUnknownError(error);
	}
	if (typeof created.success !== "boolean" || !Array.isArray(created.errors))
		throw new CmsMediaBucketCreateOutcomeUnknownError(
			new Error("R2 bucket creation response invalid"),
		);
	if (!created.success) {
		// A concurrent repair may have won between the inspection and create.
		const afterConflict = await inspectCmsMediaBucket(config, slug);
		if (afterConflict.exists) return { ...afterConflict, created: false };
		throw new Error(
			`R2 bucket creation failed: ${created.errors.map((error) => error.message).join("; ") || `HTTP ${created.status}`}`,
		);
	}
	try {
		const confirmed = await inspectCmsMediaBucket(config, slug);
		if (!confirmed.exists)
			throw new Error("R2 bucket absent after successful creation");
		return { ...confirmed, created: true };
	} catch (error) {
		throw new CmsMediaBucketCreateOutcomeUnknownError(error);
	}
}

export async function deleteCmsMediaBucket(
	config: CmsProvisioningConfig,
	slug: string,
): Promise<boolean> {
	const bucketName = cmsMediaBucketName(slug);
	const basePath = `/accounts/${config.accountId}/r2/buckets/${bucketName}`;
	const bucket = await cfFetch(config, basePath);
	if (bucket.status === 404) return true;
	if (!bucket.success)
		throw new Error(
			`R2 bucket inspection failed: ${bucket.errors.map((error) => error.message).join("; ") || `HTTP ${bucket.status}`}`,
		);

	// Cloudflare refuses to delete a nonempty bucket. The bucket is dedicated to
	// this tenant; remove its objects in bounded batches before deleting it.
	for (let page = 0; page < 1_000; page++) {
		const list = await cfFetch<Array<{ key: string }>>(
			config,
			`${basePath}/objects?per_page=1000`,
		);
		if (!list.success)
			throw new Error(
				`R2 object listing failed: ${list.errors.map((error) => error.message).join("; ") || `HTTP ${list.status}`}`,
			);
		if (list.result.length === 0) break;
		for (let offset = 0; offset < list.result.length; offset += 20) {
			const outcomes = await Promise.allSettled(
				list.result.slice(offset, offset + 20).map(async ({ key }) => {
					const objectPath = key.split("/").map(encodeURIComponent).join("/");
					const deleted = await cfFetch(
						config,
						`${basePath}/objects/${objectPath}`,
						{ method: "DELETE" },
					);
					if (!deleted.success && deleted.status !== 404)
						throw new Error(
							`R2 object deletion failed: ${deleted.errors.map((error) => error.message).join("; ") || `HTTP ${deleted.status}`}`,
						);
				}),
			);
			const failed = outcomes.find(
				(outcome): outcome is PromiseRejectedResult =>
					outcome.status === "rejected",
			);
			if (failed) throw failed.reason;
		}
		if (page === 999)
			throw new Error("R2 bucket cleanup exceeded 1,000 object batches");
	}
	const deleted = await cfFetch(config, basePath, { method: "DELETE" });
	if (deleted.success || deleted.status === 404) return true;
	throw new Error(
		`R2 bucket deletion failed: ${deleted.errors.map((error) => error.message).join("; ") || `HTTP ${deleted.status}`}`,
	);
}

/**
 * Delete every published bundle and static object for a slug, then clear `tenant_bundles`
 * rows. Used during deprovision and not exposed otherwise.
 */
async function purgeBundlesForSlug(
	bindings: CmsBundlesBindings,
	slug: string,
): Promise<boolean> {
	for (const prefix of [`${slug}/`, `static/${slug}/`]) {
		// Restart at the first page after deletion: an R2 cursor over a changing
		// prefix can skip keys that moved into the deleted page.
		for (let page = 0; page < 10_000; page++) {
			const list = await bindings.bundlesBucket.list({ prefix });
			const keys = list.objects.map((object) => object.key);
			if (keys.length === 0) break;
			await bindings.bundlesBucket.delete(keys);
			if (page === 9_999)
				throw new Error(
					`CMS bundle cleanup exceeded 10,000 batches for ${prefix}`,
				);
		}
	}

	await deleteCmsBundles(cmsQueryDb(bindings.platformDb), slug);
	return true;
}

/**
 * Deprovision a CMS app — delete its R2 media bucket and every bundle artifact
 * plus tenant_bundles row. Historical D1 databases are retired separately.
 * Errors are collected;
 * partial cleanup is preferred to none.
 */
export async function deprovisionCms(
	bindings: CmsBundlesBindings,
	slug: string,
	deleteMediaBucket: () => Promise<boolean>,
): Promise<CmsDeprovisionResult> {
	const errors: string[] = [];

	let deletedR2 = false;
	let deletedBundles = false;

	try {
		deletedR2 = await deleteMediaBucket();
	} catch (err) {
		errors.push(`R2: ${err instanceof Error ? err.message : String(err)}`);
	}

	try {
		deletedBundles = await purgeBundlesForSlug(bindings, slug);
	} catch (err) {
		errors.push(`Bundles: ${err instanceof Error ? err.message : String(err)}`);
	}

	return {
		success: errors.length === 0,
		slug,
		deletedR2,
		deletedBundles,
		errors,
	};
}
