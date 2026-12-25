import { expect, test } from "bun:test";
import { parseRunEventAddress } from "./run-events";

const source = {
	addressCommand: [],
	event: "run",
	scopes: ["read"],
	turnOnSay: "turn on",
	retrySay: "retry",
};
const parse = (value: unknown) =>
	parseRunEventAddress(JSON.stringify(value), source);

test("uses only a remote address the app reported as remote", () => {
	expect(parse({ url: "https://mac.example/mcp", connect: true })).toEqual({
		address: "https://mac.example/mcp",
	});
	expect(parse({ url: "http://127.0.0.1:3773/mcp", connect: false })).toEqual({
		problem: "turn on",
	});
	for (const value of [
		null,
		{ url: "https://mac.example/mcp" },
		{ url: "http://mac.example/mcp", connect: true },
		{ url: "https://user:pass@mac.example/mcp", connect: true },
		{ url: "https://mac.example/mcp?token=x", connect: true },
	])
		expect(parse(value)).toEqual({ problem: "retry" });
	expect(parseRunEventAddress("No running server", source)).toEqual({
		problem: "retry",
	});
});
