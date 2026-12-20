import { describe, expect, it } from "vite-plus/test";
import { pastedFiles } from "./composer-input-controls";

describe("composer input paste", () => {
	it("attaches pasted files only when the clipboard has no plain text", () => {
		const clipboard = new DataTransfer();
		const image = new File(["image"], "image.png", { type: "image/png" });
		clipboard.items.add(image);

		expect(pastedFiles(clipboard)).toEqual([image]);

		clipboard.setData("text/plain", "Copied cell");
		expect(pastedFiles(clipboard)).toEqual([]);
	});
});
