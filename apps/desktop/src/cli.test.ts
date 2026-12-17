/// <reference types="bun-types" />
import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

const fetch = mock(async (_url: string): Promise<Response> => new Response());
mock.module("electron", () => ({
	app: {},
	net: { fetch },
	Notification: class {},
}));

const { fetchRelease } = await import("./cli");

const version = "1.2.3";
const asset = `tedix-${version}-darwin-${process.arch === "arm64" ? "arm64" : "x64"}`;
const binary = Buffer.from("tedix binary");
const sha256 = createHash("sha256").update(binary).digest("hex");
const sums = `${sha256} *${asset}\n`;

test.each([
	{ name: "SHA256SUMS", chunkBytes: 1024, chunksAtLimit: 64 },
	{ name: asset, chunkBytes: 1024 * 1024, chunksAtLimit: 300 },
])(
	"rejects and cancels an oversized $name stream",
	async ({ name, chunkBytes, chunksAtLimit }) => {
		const chunk = new Uint8Array(chunkBytes);
		const cancel = mock(() => {});
		let pulls = 0;
		const body = new ReadableStream(
			{
				pull(controller) {
					pulls += 1;
					if (pulls > chunksAtLimit + 1) {
						controller.error(new Error("Read past the size limit"));
						return;
					}
					controller.enqueue(chunk);
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		fetch.mockImplementation(async (url) =>
			url.endsWith(`/${name}`) ? new Response(body) : new Response(sums),
		);

		await expect(fetchRelease(version)).rejects.toThrow(
			`The download for releases/${version}/${name} exceeds the ${chunkBytes * chunksAtLimit}-byte size limit`,
		);
		expect(pulls).toBe(chunksAtLimit + 1);
		expect(cancel).toHaveBeenCalledTimes(1);
	},
);

test("accepts a SHA256SUMS response at the limit and verifies the binary", async () => {
	fetch.mockImplementation(async (url) =>
		url.endsWith("/SHA256SUMS")
			? new Response(sums.padEnd(64 * 1024))
			: new Response(binary),
	);

	await expect(fetchRelease(version)).resolves.toEqual(binary);
});
