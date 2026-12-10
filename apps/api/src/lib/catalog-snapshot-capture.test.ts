import { describe, expect, it } from "vite-plus/test";
import {
	assertSnapshotCaptureUrl,
	readSnapshotParts,
} from "./catalog-snapshot-capture";

const item = {
	source: "chatgpt",
	sourceAppId: "a",
	name: "A",
	connectorType: "MCP",
	developerType: "THIRD_PARTY",
};

/** Stand-in for the browser page: holds a snapshot and answers the two kinds of read. */
function page(snapshot: {
	expectedSourceCount: number;
	capturedSourceCount: number;
	items: unknown[];
}) {
	return async (script: string) => {
		const slice = script.match(/\.slice\((\d+), (\d+)\)$/);
		if (slice) return snapshot.items.slice(Number(slice[1]), Number(slice[2]));
		return {
			expectedSourceCount: snapshot.expectedSourceCount,
			capturedSourceCount: snapshot.capturedSourceCount,
			itemCount: snapshot.items.length,
		};
	};
}

function read(snapshot: Parameters<typeof page>[0]) {
	return readSnapshotParts(page(snapshot), "snapshot()", async () => {});
}

describe("supplier snapshot boundary", () => {
	it("rejects an incomplete capture before any part is stored", async () => {
		await expect(
			read({
				expectedSourceCount: 200,
				capturedSourceCount: 20,
				items: [item],
			}),
		).rejects.toThrow("incomplete");
	});
	it("rejects credentialed, private and platform origins", () => {
		for (const url of [
			"http://example.com",
			"https://127.1/",
			"https://169.254.169.254",
			"https://api.tedix.dev",
			"https://user:password@example.com",
		])
			expect(() => assertSnapshotCaptureUrl(url)).toThrow();
		expect(assertSnapshotCaptureUrl("https://example.com/path")).toBe(
			"https://example.com",
		);
	});
});
