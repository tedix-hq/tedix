import { expect, test } from "bun:test";
import { formatDuration } from "./format-colors";

test("formatDuration carries rounded values into the next unit", () => {
	expect(formatDuration(999.4)).toBe("999ms");
	expect(formatDuration(999.7)).toBe("1.0s");
	expect(formatDuration(59_949)).toBe("59.9s");
	expect(formatDuration(59_970)).toBe("1m 0.0s");
	expect(formatDuration(119_949)).toBe("1m 59.9s");
	expect(formatDuration(119_960)).toBe("2m 0.0s");
});
