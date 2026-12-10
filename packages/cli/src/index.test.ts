import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readMcpAuthHeaders } from "./auth-resolve";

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
