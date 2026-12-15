import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readMcpAuthHeaders } from "./auth-resolve";
import { commandMap, topLevelHelp } from "./command-registry";
import { parseOptions } from "./options";

test("Work comment refuses text given twice", () => {
	const parse = (...args: string[]) =>
		parseOptions(["-w", "connect", "work", "comment", "id", ...args]);
	expect(() => parse("a", "--body", "b")).toThrow("Pass the comment text once");
	expect(() => parse("--body", "a", "--text", "b")).toThrow(
		"Pass the comment text once",
	);
	expect(parse("--message", "b").options.positionals).toEqual([
		"comment",
		"id",
		"b",
	]);
});

test("--paths and --hours are only valid with who", () => {
	const only = "--paths and --hours are only valid with who";
	expect(() =>
		parseOptions(["-w", "connect", "work", "list", "--paths", "a"]),
	).toThrow(only);
	expect(() =>
		parseOptions([
			"-w",
			"connect",
			"work",
			"claim-files",
			"id",
			"--hours",
			"3",
		]),
	).toThrow(only);
	const { options } = parseOptions(["who", "--hours", "48", "--paths", "a,b"]);
	expect(options.whoHours).toBe("48");
	expect(options.whoPaths).toBe("a,b");
});

test("who rejects a non-positive or non-numeric --hours", () => {
	for (const hours of ["abc", "0", "-3", "1e3", ""]) {
		expect(() => parseOptions(["who", "--hours", hours])).toThrow("--hours");
	}
});

test("the command map lists all five audit verbs", () => {
	expect(commandMap()).toContain(
		"tedix audit <search|export|changes|change|activity>",
	);
});

test("Work help shows the requested verb's section when available", () => {
	const help = (...args: string[]) => {
		const { command, options } = parseOptions([
			"-w",
			"connect",
			"work",
			...args,
		]);
		expect(options.help).toBe(true);
		return topLevelHelp(command, options.positionals?.[0]);
	};
	const comment = help("comment", "--help");
	expect(comment).toStartWith("Usage: tedix work comment ");
	expect(comment).toContain("--evidence <ref>");
	expect(comment).toContain("Example:\n  tedix -w connect work comment ");
	expect(comment).not.toContain("Lifecycle:");
	const epicGet = help("epic-get", "-h");
	expect(epicGet).toStartWith("Usage: tedix work epic-get ");
	expect(epicGet).toContain("Example:\n  tedix -w connect work epic-get ");
	expect(epicGet).not.toContain("Lifecycle:");
	const overview = help("--help");
	expect(overview).toContain("Lifecycle:");
	expect(help("trailers", "--help")).toBe(overview);
});

describe("readMcpAuthHeaders", () => {
	let savedBearer: string | undefined;
	let savedMcpKey: string | undefined;
	let savedRawApiKey: string | undefined;

	beforeEach(() => {
		savedBearer = process.env.TEDIX_MCP_BEARER_TOKEN;
		savedMcpKey = process.env.TEDIX_MCP_API_KEY;
		savedRawApiKey = process.env.TEDIX_API_KEY;
		delete process.env.TEDIX_MCP_BEARER_TOKEN;
		delete process.env.TEDIX_MCP_API_KEY;
		delete process.env.TEDIX_API_KEY;
	});

	afterEach(() => {
		if (savedBearer !== undefined)
			process.env.TEDIX_MCP_BEARER_TOKEN = savedBearer;
		else delete process.env.TEDIX_MCP_BEARER_TOKEN;
		if (savedMcpKey !== undefined) process.env.TEDIX_MCP_API_KEY = savedMcpKey;
		else delete process.env.TEDIX_MCP_API_KEY;
		if (savedRawApiKey !== undefined)
			process.env.TEDIX_API_KEY = savedRawApiKey;
		else delete process.env.TEDIX_API_KEY;
	});

	test("raw Tedix API keys are not treated as MCP credentials", () => {
		process.env.TEDIX_API_KEY = "sk_raw_api_key";
		expect(readMcpAuthHeaders()).toBeNull();
	});
});
