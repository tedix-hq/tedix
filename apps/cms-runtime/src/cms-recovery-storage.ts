import { createHash } from "node:crypto";
import {
	isCmsRecoveryControl,
	isCmsRecoveryManifest,
	type CmsRecoveryControl,
	type CmsRecoveryManifest,
} from "./cms-recovery-manifest";
import type { VerifiedMediaObject } from "./tenant-media-backup";

export function cmsRecoveryPrefix(siteId: string, captureId: string): string {
	return `recovery/${siteId}/${captureId}/`;
}

export function cmsRecoveryControlKey(
	siteId: string,
	captureId: string,
): string {
	return `${cmsRecoveryPrefix(siteId, captureId)}control.json`;
}

export async function putCmsRecoveryControl(
	storage: R2Bucket,
	control: CmsRecoveryControl,
): Promise<void> {
	await storage.put(
		cmsRecoveryControlKey(control.siteId, control.captureId),
		JSON.stringify(control),
		{
			httpMetadata: { contentType: "application/json" },
		},
	);
}

/** Read the private capture, including every backed-up byte, before a restore drill. */
export async function readVerifiedCmsRecoveryCapture(
	storage: R2Bucket,
	identity: { siteId: string; slug: string; captureId: string },
	prefix = cmsRecoveryPrefix(identity.siteId, identity.captureId),
): Promise<{ manifest: CmsRecoveryManifest; records: VerifiedMediaObject[] }> {
	const [controlObject, manifestObject] = await Promise.all([
		storage.get(`${prefix}control.json`),
		storage.get(`${prefix}manifest.json`),
	]);
	const control = controlObject ? await controlObject.json() : null;
	const manifestValue = manifestObject ? await manifestObject.json() : null;
	if (!isCmsRecoveryControl(control, identity) || control.state !== "verified")
		throw new Error("CMS restore drill capture is not verified");
	if (!isCmsRecoveryManifest(manifestValue, identity))
		throw new Error("CMS restore drill manifest invalid");
	if (Date.now() >= Date.parse(manifestValue.retainUntil))
		throw new Error("CMS restore drill capture expired");
	const records: VerifiedMediaObject[] = [];
	const inventoryHash = createHash("sha256");
	for (let page = 0; page < manifestValue.media.pageCount; page++) {
		const key = `${prefix}pages/${String(page).padStart(8, "0")}.json`;
		const object = await storage.get(key);
		if (!object) throw new Error("CMS restore drill media page missing");
		const value = await object.json();
		if (!Array.isArray(value))
			throw new Error("CMS restore drill media page invalid");
		for (const candidate of value) {
			const record = candidate as Partial<VerifiedMediaObject>;
			if (
				!record ||
				typeof record.key !== "string" ||
				!record.key ||
				!Number.isSafeInteger(record.size) ||
				(record.size ?? -1) < 0 ||
				typeof record.etag !== "string" ||
				!record.etag ||
				typeof record.sha256 !== "string" ||
				!/^[0-9a-f]{64}$/.test(record.sha256) ||
				[
					record.contentType,
					record.cacheControl,
					record.contentDisposition,
					record.contentEncoding,
					record.contentLanguage,
				].some(
					(metadata) => metadata !== undefined && typeof metadata !== "string",
				)
			)
				throw new Error("CMS restore drill media record invalid");
			records.push(record as VerifiedMediaObject);
			inventoryHash.update(
				JSON.stringify([record.key, record.size, record.etag]),
			);
		}
	}
	if (
		records.length !== manifestValue.media.count ||
		records.reduce((sum, record) => sum + record.size, 0) !==
			manifestValue.media.bytes ||
		new Set(records.map((record) => record.key)).size !== records.length ||
		inventoryHash.digest("hex") !== manifestValue.media.sourceInventorySha256
	)
		throw new Error("CMS restore drill media manifest mismatch");
	for (const record of records) {
		const object = await storage.get(
			`${prefix}media/${encodeURIComponent(record.key)}`,
		);
		if (!object?.body || object.size !== record.size)
			throw new Error("CMS restore drill media backup missing");
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of object.body) {
			hash.update(chunk);
			bytes += chunk.byteLength;
		}
		if (bytes !== record.size || hash.digest("hex") !== record.sha256)
			throw new Error("CMS restore drill media backup bytes changed");
	}
	return { manifest: manifestValue, records };
}

/** Keep the ownership tombstone so interrupted purges can resume safely. */
export async function purgeCmsRecoveryObjects(
	storage: R2Bucket,
	control: CmsRecoveryControl,
): Promise<void> {
	if (control.state === "purged") return;
	const prefix = cmsRecoveryPrefix(control.siteId, control.captureId);
	const controlKey = cmsRecoveryControlKey(control.siteId, control.captureId);
	await putCmsRecoveryControl(storage, { ...control, state: "purging" });
	// The public status path checks control first. Removing the manifest before
	// media also makes a partial purge unusable by any future restore operator.
	await storage.delete(`${prefix}manifest.json`);
	for (let pageNumber = 0; pageNumber < 1000; pageNumber++) {
		const page = await storage.list({ prefix, limit: 1000 });
		const removable = page.objects
			.map((object) => object.key)
			.filter((key) => key !== controlKey);
		if (removable.length) await storage.delete(removable);
		if (!removable.length) {
			await putCmsRecoveryControl(storage, { ...control, state: "purged" });
			return;
		}
	}
	throw new Error("CMS recovery purge exceeded page limit");
}
