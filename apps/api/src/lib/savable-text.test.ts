import { expect, it } from "vite-plus/test";
import { requireSavableText } from "./savable-text";

it.each(["\uD800", "\uDC00", "😀\uD800", "\uDC00😀"])(
	"refuses a half character in nested values: %j",
	(text) => {
		expect(() => requireSavableText({ content: { rows: [[text]] } })).toThrow(
			"content.rows[0][0] holds half of a character",
		);
	},
);
