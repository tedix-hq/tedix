import { describe, expect, it } from "vite-plus/test";
import {
	advanceCmsSiteRestoreReceipt,
	claimCmsSiteRestoreReceipt,
	readCmsSiteRestoreReceipt,
	type CmsSiteRestoreReceipt,
} from "./cms-site-restore-receipt";

const identity = {
	siteId: "00000000-0000-4000-8000-0000000000a1",
	slug: "restore-proof",
	captureId: "00000000-0000-4000-8000-0000000000ca",
	generation: "3d2a177a-34e1-4caa-83b1-af457c26e4c0",
};

function receipt(): CmsSiteRestoreReceipt {
	return {
		version: 1,
		...identity,
		phase: "claimed",
		mode: "restore",
		createdAt: "2026-09-29T00:00:00.000Z",
		updatedAt: "2026-09-29T00:00:00.000Z",
		bundle: { version: 7, etag: "bundle-etag" },
	};
}

const fenced: CmsSiteRestoreReceipt = {
	...receipt(),
	phase: "fenced",
	updatedAt: "2026-09-29T00:00:01.000Z",
};

function storage(initial?: CmsSiteRestoreReceipt) {
	let saved = initial ? { value: initial, etag: "etag-0" } : null;
	let revision = 0;
	return {
		get: async (_key: string) =>
			saved
				? {
						etag: saved.etag,
						json: async () => saved?.value,
					}
				: null,
		put: async (
			_key: string,
			body: string,
			options: {
				onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string };
			},
		) => {
			if (options.onlyIf?.etagDoesNotMatch === "*" && saved) return null;
			if (
				options.onlyIf?.etagMatches &&
				options.onlyIf.etagMatches !== saved?.etag
			)
				return null;
			revision++;
			saved = { value: JSON.parse(body), etag: `etag-${revision}` };
			return { etag: saved.etag };
		},
	} as unknown as R2Bucket;
}

describe("CMS site restore receipt", () => {
	it("claims once and rejects a concurrent stale phase write", async () => {
		const bucket = storage();
		const first = await claimCmsSiteRestoreReceipt(bucket, receipt());
		await expect(
			claimCmsSiteRestoreReceipt(bucket, receipt()),
		).rejects.toThrow();
		const second = await advanceCmsSiteRestoreReceipt(bucket, first, fenced);
		await expect(
			advanceCmsSiteRestoreReceipt(bucket, first, {
				...fenced,
				updatedAt: "2026-09-29T00:00:02.000Z",
			}),
		).rejects.toThrow();
		expect(await readCmsSiteRestoreReceipt(bucket, identity)).toEqual(second);
	});

	it("preserves the claim after invalid transitions", async () => {
		const bucket = storage();
		const current = await claimCmsSiteRestoreReceipt(bucket, receipt());
		for (const changed of [
			{ updatedAt: current.receipt.updatedAt },
			{ generation: "16acb373-b829-4562-bd0c-2607c54764ca" },
			{ bundle: { version: 8, etag: "bundle-etag" } },
			{ phase: "released" as const },
		]) {
			await expect(
				advanceCmsSiteRestoreReceipt(bucket, current, {
					...fenced,
					...changed,
				}),
			).rejects.toThrow();
		}
		expect(await readCmsSiteRestoreReceipt(bucket, identity)).toEqual(current);
	});

	it("rejects a stored receipt for another site", async () => {
		const bucket = storage({
			...receipt(),
			siteId: "00000000-0000-4000-8000-0000000000a2",
		});
		await expect(readCmsSiteRestoreReceipt(bucket, identity)).rejects.toThrow();
	});
});
