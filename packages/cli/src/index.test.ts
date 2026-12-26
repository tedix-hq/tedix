import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { topLevelHelp } from "./command-help";
import { workVerbNames } from "./work";
import { readMcpAuthHeaders } from "./mcp-auth-headers";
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

test("--poll-interval-ms requires at least 250 ms", () => {
	const parse = (value: string) =>
		parseOptions(["--poll-interval-ms", value]).options.pollIntervalMs;
	expect(() => parse("249")).toThrow("--poll-interval-ms");
	expect(parse("250")).toBe(250);
});

test.each([
	[["audit", "--out=f.csv", "search"], "--out", "search"],
	[["audit", "search", "--resource", "tool"], "--resource", "search"],
	[["audit", "export", "--subject", "id"], "--subject", "export"],
	[["--json", "audit", "export"], "--json", "export"],
	[["audit", "changes", "--action", "x"], "--action", "changes"],
	[["audit", "change", "id", "--limit", "10"], "--limit", "change"],
	[
		["audit", "activity", "--resource-type", "y"],
		"--resource-type",
		"activity",
	],
] as const)("audit rejects unsupported flags in %j", (args, flag, verb) => {
	expect(() => parseOptions([...args])).toThrow(
		`${flag} is not valid with audit ${verb}`,
	);
});

test("audit export preserves the filter, format and output path", () => {
	const { options } = parseOptions([
		"audit",
		"export",
		"--resource-type",
		"work",
		"--format",
		"csv",
		"-o",
		"f.csv",
	]);
	expect(options.audit).toMatchObject({
		resourceType: "work",
		format: "csv",
		out: "f.csv",
	});
});

test("audit help bypasses export flag validation", () => {
	expect(
		parseOptions(["audit", "export", "--help", "--json"]).options.help,
	).toBe(true);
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
	expect(help("comment", "--help")).toStartWith("Usage: tedix work comment ");
	expect(help("epic-get", "-h")).toStartWith("Usage: tedix work epic-get ");
	const overview = help("--help");
	expect(overview).toContain("tedix work <verb>");
	// The map names every verb, and no verb answers with the map instead.
	for (const verb of workVerbNames()) {
		if (verb !== "context")
			expect(overview).toMatch(new RegExp(`\\b${verb}\\b`));
		expect(help(verb, "--help")).toStartWith("Usage: tedix work ");
	}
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
