import { expect, test } from "bun:test";
import {
	linkSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diskUsage, diskUsageYielding, StorageBlocks } from "./storage-blocks";
import { uniqueBlocks } from "./storage-extents";

test("counts overlapping extents once across bitmap groups", () => {
	const groups = new Map<number, bigint>();
	expect(uniqueBlocks(groups, 254, 4)).toBe(4);
	expect(uniqueBlocks(groups, 253, 6)).toBe(2);
	expect(uniqueBlocks(groups, 254, 4)).toBe(0);
});

test("both disk scans count hardlinked files but charge their blocks once", async () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-storage-blocks-"));
	try {
		const file = join(root, "file");
		writeFileSync(file, Buffer.alloc(8192, 1));
		linkSync(file, join(root, "link"));
		const expected = { bytes: statSync(file).blocks * 512, files: 2, dirs: 0 };

		expect(diskUsage(root, new StorageBlocks())).toEqual(expected);
		expect(await diskUsageYielding(root, new StorageBlocks())).toEqual(
			expected,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
