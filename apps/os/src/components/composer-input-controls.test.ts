import { describe, expect, it } from "vite-plus/test";
import { appendTypedText, pastedFiles } from "./composer-input-controls";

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

describe("text typed outside the message box", () => {
	it("starts on its own line after a closed code block or a divider", () => {
		expect(appendTypedText("```\nls\n```", "why?")).toBe("```\nls\n```\nwhy?");
		expect(appendTypedText("before\n\n---", "after")).toBe(
			"before\n\n---\nafter",
		);
		expect(appendTypedText("```\nls", "-la")).toBe("```\nls-la");
		expect(appendTypedText("hello", "!")).toBe("hello!");
	});
});
