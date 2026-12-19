import { createHash } from "node:crypto";
import {
	cmsRecoveryPrefix,
	readVerifiedCmsRecoveryCapture,
} from "./cms-recovery-workflow";
import {
	cmsSiteDrillPrefix,
	type CmsSiteDrillIdentity,
} from "./cms-site-drill-identity";

/** Make a private, verified copy outside the capture purge prefix. */
export async function readSiteDrillCapture(
	storage: R2Bucket,
	drill: CmsSiteDrillIdentity,
) {
	const identity = {
		siteId: drill.siteId,
		slug: drill.slug,
		captureId: drill.captureId,
	};
	const prefix = cmsSiteDrillPrefix(drill);
	if (await storage.get(`${prefix}manifest.json`))
		return readVerifiedCmsRecoveryCapture(storage, identity, prefix);
	const original = await readVerifiedCmsRecoveryCapture(storage, identity);
	if (original.manifest.media.pageCount !== 1)
		throw new Error("CMS site restore drill expected one captured media page");
	const originalPrefix = cmsRecoveryPrefix(drill.siteId, drill.captureId);
	for (const record of original.records) {
		const source = await storage.get(
			`${originalPrefix}media/${encodeURIComponent(record.key)}`,
		);
		if (!source?.body || source.size !== record.size)
			throw new Error("CMS site restore drill source backup disappeared");
		const sourceHash = createHash("sha256");
		let sourceBytes = 0;
		const stream = source.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					sourceHash.update(chunk);
					sourceBytes += chunk.byteLength;
					controller.enqueue(chunk);
				},
			}),
		);
		const fixedLength = new FixedLengthStream(record.size);
		const abort = new AbortController();
		const piping = stream.pipeTo(fixedLength.writable, {
			signal: abort.signal,
		});
		const destinationKey = `${prefix}media/${encodeURIComponent(record.key)}`;
		const storing = Promise.resolve().then(() =>
			storage.put(destinationKey, fixedLength.readable, {
				httpMetadata: {
					contentType: record.contentType,
					cacheControl: record.cacheControl,
					contentDisposition: record.contentDisposition,
					contentEncoding: record.contentEncoding,
					contentLanguage: record.contentLanguage,
				},
			}),
		);
		let written: R2Object | null;
		try {
			[written] = await Promise.all([storing, piping]);
		} catch (error) {
			abort.abort();
			await Promise.allSettled([storing, piping]);
			throw error;
		}
		if (
			!written ||
			sourceBytes !== record.size ||
			written.size !== sourceBytes ||
			sourceHash.digest("hex") !== record.sha256
		)
			throw new Error("CMS site restore drill source copy digest mismatch");
		const reread = await storage.get(destinationKey);
		if (!reread?.body || reread.size !== record.size)
			throw new Error("CMS site restore drill copied backup missing");
		const targetHash = createHash("sha256");
		let targetBytes = 0;
		for await (const chunk of reread.body) {
			targetHash.update(chunk);
			targetBytes += chunk.byteLength;
		}
		if (
			targetBytes !== record.size ||
			targetHash.digest("hex") !== record.sha256
		)
			throw new Error("CMS site restore drill copied backup digest mismatch");
	}
	await storage.put(
		`${prefix}pages/00000000.json`,
		JSON.stringify(original.records),
		{ httpMetadata: { contentType: "application/json" } },
	);
	await storage.put(
		`${prefix}control.json`,
		JSON.stringify({
			version: 1,
			siteId: drill.siteId,
			slug: drill.slug,
			captureId: drill.captureId,
			createdAt: original.manifest.capturedAt,
			state: "verified",
		}),
		{ httpMetadata: { contentType: "application/json" } },
	);
	await storage.put(
		`${prefix}manifest.json`,
		JSON.stringify(original.manifest),
		{ httpMetadata: { contentType: "application/json" } },
	);
	return readVerifiedCmsRecoveryCapture(storage, identity, prefix);
}
