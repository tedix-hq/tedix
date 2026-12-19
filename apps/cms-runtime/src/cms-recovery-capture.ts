import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkflowStep } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import {
	CAPTURE_MEDIA_PAGE_SIZE,
	CMS_RECOVERY_DIGEST_ALGORITHM,
	MAX_CAPTURE_MEDIA_OBJECTS,
	MAX_CAPTURE_MEDIA_PAGES,
	isCmsRecoveryControl,
	isCmsRecoveryManifest,
	type CmsRecoveryManifest,
	type CmsRecoveryManifestV2,
	type CmsRecoveryParams,
} from "./cms-recovery-manifest";
import {
	cmsRecoveryControlKey,
	cmsRecoveryPrefix,
	putCmsRecoveryControl,
} from "./cms-recovery-storage";
import {
	copyAndVerifyMediaObject,
	digestSourceMediaObject,
	inventoryMedia,
	listMediaPage,
} from "./tenant-media-backup";
import type { Env } from "./env";

export async function captureCmsRecovery(
	env: Env,
	step: WorkflowStep,
	params: CmsRecoveryParams,
	/** Restore undo captures already hold the stronger site restore fence. */
	assertCapturePause?: () => Promise<boolean>,
): Promise<CmsRecoveryManifest> {
	const prefix = cmsRecoveryPrefix(params.siteId, params.captureId);
	const controlKey = cmsRecoveryControlKey(params.siteId, params.captureId);
	const storedControl = await env.RECOVERY_STORAGE.get(controlKey);
	const control = storedControl ? await storedControl.json() : null;
	if (!isCmsRecoveryControl(control, params))
		throw new Error("CMS recovery control unavailable");
	if (control.state === "verified") {
		const storedManifest = await env.RECOVERY_STORAGE.get(
			`${prefix}manifest.json`,
		);
		const value = storedManifest ? await storedManifest.json() : null;
		if (!isCmsRecoveryManifest(value, params))
			throw new Error("CMS recovery completed manifest unavailable");
		return value;
	}
	if (control.state !== "queued" && control.state !== "running")
		throw new Error("CMS recovery control is terminal");
	await putCmsRecoveryControl(env.RECOVERY_STORAGE, {
		...control,
		state: "running",
	});
	const authority = await step.do("capture-authority", async () => {
		const current = await readRecoveryAuthority(env, params.slug);
		if (!current || current.siteId !== params.siteId)
			throw new Error("CMS recovery site authority changed");
		const stub = durableObjectStubByName(
			env.DB_DO,
			env,
			params.slug,
		) as unknown as {
			captureRecoverySnapshot(): Promise<{
				bookmark: string;
				databaseDigest: string;
			} | null>;
		};
		const snapshot = await stub.captureRecoverySnapshot();
		if (!snapshot?.bookmark || !/^[0-9a-f]{64}$/.test(snapshot.databaseDigest))
			throw new Error("CMS recovery database snapshot unavailable");
		return { current, ...snapshot, capturedAt: new Date().toISOString() };
	});
	const source = {
		accountId: env.CF_ACCOUNT_ID,
		token: env.CLOUDFLARE_R2_API_TOKEN,
		jurisdiction: env.CF_R2_JURISDICTION,
		slug: params.slug,
	};
	const initialInventory = await step.do("initial-media-inventory", () =>
		inventoryMedia(source),
	);
	let cursor: string | undefined;
	let pageCount = 0;
	let count = 0;
	let bytes = 0;
	let destinationInventoryHash = createHash("sha256");
	do {
		if (pageCount >= MAX_CAPTURE_MEDIA_PAGES)
			throw new Error("CMS media backup exceeded page limit");
		const pageNumber = pageCount;
		const page = await step.do(`copy-media-page-${pageNumber}`, async () => {
			const listed = await listMediaPage({
				...source,
				cursor,
				pageSize: CAPTURE_MEDIA_PAGE_SIZE,
			});
			const records = [];
			for (const object of listed.objects) {
				const destinationKey = `${prefix}media/${encodeURIComponent(object.key)}`;
				records.push(
					await copyAndVerifyMediaObject({
						...source,
						object,
						destination: env.RECOVERY_STORAGE,
						destinationKey,
					}),
				);
			}
			const manifestKey = `${prefix}pages/${String(pageNumber).padStart(8, "0")}.json`;
			await env.RECOVERY_STORAGE.put(manifestKey, JSON.stringify(records), {
				httpMetadata: { contentType: "application/json" },
			});
			return {
				cursor: listed.cursor,
				count: records.length,
				bytes: records.reduce((sum, record) => sum + record.size, 0),
				inventory: records.map(
					({ key, size, etag }) => [key, size, etag] as const,
				),
			};
		});
		for (const record of page.inventory)
			destinationInventoryHash.update(JSON.stringify(record));
		count += page.count;
		bytes += page.bytes;
		cursor = page.cursor;
		pageCount++;
		if (count > MAX_CAPTURE_MEDIA_OBJECTS)
			throw new Error("CMS media backup exceeded page limit");
	} while (cursor);
	const copiedInventoryHash = destinationInventoryHash.digest("hex");
	for (let pageNumber = 0; pageNumber < pageCount; pageNumber++) {
		await step.do(`verify-source-media-page-${pageNumber}`, async () => {
			const manifestKey = `${prefix}pages/${String(pageNumber).padStart(8, "0")}.json`;
			const object = await env.RECOVERY_STORAGE.get(manifestKey);
			if (!object) throw new Error("CMS media backup page missing");
			const records = (await object.json()) as Array<{
				key: string;
				size: number;
				sha256: string;
			}>;
			for (const record of records) {
				const current = await digestSourceMediaObject({
					...source,
					key: record.key,
				});
				if (current.bytes !== record.size || current.sha256 !== record.sha256)
					throw new Error("CMS media source bytes changed during capture");
			}
		});
	}
	const verified = await step.do("verify-source-stability", async () => {
		const [current, finalInventory] = await Promise.all([
			readRecoveryAuthority(env, params.slug),
			inventoryMedia(source),
		]);
		if (
			!current ||
			current.siteId !== params.siteId ||
			current.bundle.version !== authority.current.bundle.version ||
			current.bundle.etag !== authority.current.bundle.etag
		)
			throw new Error("CMS recovery bundle changed during capture");
		const stub = durableObjectStubByName(
			env.DB_DO,
			env,
			params.slug,
		) as unknown as {
			captureRecoverySnapshot(): Promise<{
				bookmark: string;
				databaseDigest: string;
			} | null>;
		};
		const finalSnapshot = await stub.captureRecoverySnapshot();
		if (
			!finalSnapshot?.bookmark ||
			finalSnapshot.databaseDigest !== authority.databaseDigest
		)
			throw new Error("CMS database changed during recovery capture");
		if (
			finalInventory.count !== initialInventory.count ||
			finalInventory.bytes !== initialInventory.bytes ||
			finalInventory.sha256 !== initialInventory.sha256 ||
			copiedInventoryHash !== initialInventory.sha256 ||
			count !== initialInventory.count ||
			bytes !== initialInventory.bytes
		)
			throw new Error("CMS media inventory changed during recovery capture");
		return true;
	});
	if (!verified) throw new Error("CMS recovery verification failed");
	const capturedAt = authority.capturedAt;
	const retainUntil = new Date(
		Date.parse(capturedAt) + 29 * 24 * 60 * 60 * 1000,
	).toISOString();
	if (Date.now() >= Date.parse(retainUntil))
		throw new Error("CMS recovery bookmark expired before publication");
	const manifest: CmsRecoveryManifestV2 = {
		version: 2,
		siteId: params.siteId,
		slug: params.slug,
		captureId: params.captureId,
		capturedAt,
		retainUntil,
		bookmark: authority.bookmark,
		digestAlgorithm: CMS_RECOVERY_DIGEST_ALGORITHM,
		databaseDigest: authority.databaseDigest,
		bundle: authority.current.bundle,
		media: {
			count,
			bytes,
			pageCount,
			sourceInventorySha256: initialInventory.sha256,
		},
	};
	await step.do("publish-private-manifest", async () => {
		if (assertCapturePause && !(await assertCapturePause()))
			throw new Error(
				"CMS recovery scheduled-write pause expired before publication",
			);
		await env.RECOVERY_STORAGE.put(
			`${prefix}manifest.json`,
			JSON.stringify(manifest),
			{
				httpMetadata: { contentType: "application/json" },
			},
		);
	});
	return manifest;
}
