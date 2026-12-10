import { describe, expect, test } from "bun:test";
import { parseMcpCallRequest } from "./mcp-call";
import { parseOptions } from "./options";

describe("tedix mcp call", () => {
	test("rejects malformed requests and credential headers", () => {
		expect(() => parseMcpCallRequest({ prompt: "call" })).toThrow("Usage");
		expect(() => parseMcpCallRequest({ prompt: "list events/list" })).toThrow(
			"Usage",
		);
		expect(() =>
			parseMcpCallRequest({ prompt: "call events/list", params: "[1]" }),
		).toThrow("JSON object");
		expect(() =>
			parseMcpCallRequest({ prompt: "call events/list", params: "{" }),
		).toThrow("valid JSON");
		for (const header of [
			"Authorization=Bearer x",
			"cookie=a",
			"X-Tedix-Organization=other",
		]) {
			expect(() =>
				parseMcpCallRequest({ prompt: "call events/list", headers: [header] }),
			).toThrow("not allowed");
		}
		expect(() => parseOptions(["code", "x", "--header", "a=b"])).toThrow(
			"only valid with mcp call",
		);
	});
});
