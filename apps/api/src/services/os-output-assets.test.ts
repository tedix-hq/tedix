import { Buffer } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import {
	deleteOutputAssets,
	externalizeOutputAssets,
	readOutputAsset,
	storeOutputAsset,
} from "./os-output-assets";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";

beforeEach(async () => {
	await createWorkspaceTestCore("org-1", "org-a");
});

function bucket() {
	const objects = new Map<
		string,
		{ bytes: ArrayBuffer; etag: string; type?: string }
	>();
	let nextEtag = 0;
	return {
		objects,
		async put(
			key: string,
			bytes: ArrayBuffer,
			options?: { httpMetadata?: { contentType?: string } },
		) {
			objects.set(key, {
				bytes,
				etag: String(++nextEtag),
				type: options?.httpMetadata?.contentType,
			});
		},
		async get(key: string) {
			const object = objects.get(key);
			return object
				? {
						etag: object.etag,
						arrayBuffer: async () => object.bytes,
						httpMetadata: { contentType: object.type },
					}
				: null;
		},
		async head(key: string) {
			return objects.has(key) ? { key } : null;
		},
		async list({ prefix }: { prefix: string }) {
			return {
				objects: [...objects.keys()]
					.filter((key) => key.startsWith(prefix))
					.map((key) => ({ key })),
				truncated: false,
			};
		},
		async delete(keys: string[]) {
			for (const key of keys) objects.delete(key);
		},
	};
}

const picture = (fill: number, type = "image/png") => {
	const bytes = Buffer.alloc(3_000, fill);
	return {
		bytes,
		dataUrl: `data:${type};base64,${bytes.toString("base64")}`,
	};
};
let files = 0;
const scope = () => ({
	organizationId: "org-1",
	outputId: `out-${++files}`,
});

function deck(sources: { image: string }) {
	return JSON.stringify({
		kind: "presentation",
		slides: [],
		deck: {
			activeSlideId: "s1",
			slides: [
				{
					id: "s1",
					name: "One",
					elements: [
						{ id: "e1", type: "image", src: sources.image },
						{ id: "e2", type: "text", text: "data: stays text" },
					],
				},
			],
		},
	});
}

describe("images stored with a file", () => {
	it("accepts a reference the file holds and refuses one it does not", async () => {
		const store = bucket();
		const file = scope();
		const other = scope();
		const reference = await storeOutputAsset(file, picture(5).dataUrl, store);
		const body = deck({ image: reference });
		expect(await externalizeOutputAssets(file, body, store)).toBe(body);
		await expect(
			externalizeOutputAssets(other, body, store),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			externalizeOutputAssets(
				file,
				deck({ image: `tedix-asset:${"0".repeat(64)}` }),
				store,
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("refuses an embedded image the export checks refuse", async () => {
		const store = bucket();
		const pad = "<!-- ".concat("x".repeat(2_100), " -->");
		for (const source of [
			`data:text/html;base64,${Buffer.alloc(3_000, 1).toString("base64")}`,
			`data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg"><script>1</script>${pad}</svg>`)}`,
		])
			await expect(
				externalizeOutputAssets(scope(), deck({ image: source }), store),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(store.objects.size).toBe(0);
	});

	it("reads an image back only from the file that holds it", async () => {
		const store = bucket();
		const file = scope();
		const image = picture(6);
		const reference = await storeOutputAsset(file, image.dataUrl, store);
		expect(await readOutputAsset(file, reference, store)).toBe(image.dataUrl);
		expect(await readOutputAsset(scope(), reference, store)).toBeNull();
		expect(
			await readOutputAsset(
				{ ...file, organizationId: "org-2" },
				reference,
				store,
			),
		).toBeNull();
		expect(
			await readOutputAsset(file, "https://example.org/a", store),
		).toBeNull();
		await expect(
			readOutputAsset({ ...file, outputId: "../out-1" }, reference, store),
		).rejects.toThrow("Invalid output asset scope");
	});

	it.each(["oops", "{}", "[42]"])(
		"rebuilds the quota when it contains %s",
		async (contents) => {
			const store = bucket();
			const file = scope();
			const existing = await storeOutputAsset(file, picture(1).dataUrl, store);
			const quotaKey = `os-output-assets/v1/${file.organizationId}/${file.outputId}/quota`;
			await store.put(quotaKey, new TextEncoder().encode(contents).buffer);
			const corruptQuota = store.objects.get(quotaKey)!;
			const put = vi.spyOn(store, "put");

			const image = picture(2);
			const uploaded = await storeOutputAsset(file, image.dataUrl, store);

			expect(await readOutputAsset(file, uploaded, store)).toBe(image.dataUrl);
			const repairedQuota = store.objects.get(quotaKey)!;
			expect(JSON.parse(new TextDecoder().decode(repairedQuota.bytes))).toEqual(
				[outputAssetDigest(existing), outputAssetDigest(uploaded)],
			);
			expect(put).toHaveBeenCalledWith(quotaKey, repairedQuota.bytes, {
				onlyIf: { etagMatches: corruptQuota.etag },
			});
		},
	);

	it("removes a deleted file's images and no other file's", async () => {
		const store = bucket();
		const file = scope();
		const kept = scope();
		await storeOutputAsset(file, picture(8).dataUrl, store);
		await storeOutputAsset(file, picture(9).dataUrl, store);
		const reference = await storeOutputAsset(kept, picture(8).dataUrl, store);
		expect(await deleteOutputAssets(file, store)).toBe(2);
		expect(
			[...store.objects.keys()].every((key) =>
				key.startsWith(`os-output-assets/v1/org-1/${kept.outputId}/`),
			),
		).toBe(true);
		expect(await readOutputAsset(kept, reference, store)).toBe(
			picture(8).dataUrl,
		);
	});
});
