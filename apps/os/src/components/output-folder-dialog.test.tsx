import { expect, it } from "vite-plus/test";
import { normalizeFolderInput } from "./output-folder-dialog";

it("drops a trailing slash when a folder path is cut at the length limit", () => {
	const parent = "a".repeat(199);
	expect(normalizeFolderInput(`${parent}/child`)).toBe(parent);
});
