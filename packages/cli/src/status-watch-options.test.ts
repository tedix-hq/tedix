import { expect, test } from "bun:test";
import { parseOptions } from "./options";

test("status --watch takes seconds, defaults to 5, and rejects --once", () => {
	expect(parseOptions(["status", "--watch", "3"]).options.watchIntervalMs).toBe(
		3000,
	);
	expect(parseOptions(["status", "--watch"]).options.watchIntervalMs).toBe(
		5000,
	);
	expect(() => parseOptions(["status", "--watch", "--once"])).toThrow(
		/cannot be combined/,
	);
});
