import { unzipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";
import { createZip } from "./zip";

describe("createZip", () => {
	it.each(["café.csv", "報告.csv", "𠮷😀.csv"])(
		"round-trips stored and deflated payloads under %s",
		async (name) => {
			const encoder = new TextEncoder();
			const entries = [
				{ name: `stored/${name}`, data: encoder.encode("123456789") },
				{
					name: `deflated/${name}`,
					data: encoder.encode("Unicode payload 漢字😀\n".repeat(100)),
				},
				{ name: `empty/${name}`, data: new Uint8Array() },
			];
			const extracted = unzipSync(await createZip(entries));
			expect(Object.keys(extracted)).toEqual(
				entries.map((entry) => entry.name),
			);
			for (const entry of entries)
				expect(extracted[entry.name]).toEqual(entry.data);
		},
	);
});
