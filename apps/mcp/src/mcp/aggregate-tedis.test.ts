import { validateSpec } from "@json-render/core";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { TurnExecutionRestrictionSchema } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { EvaluationRequestSchema } from "@tedix/api-contract/schemas/evaluation-context";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { hydrateAggregateRuntimeKinds } from "../mcp-request-tedis";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { MEMORY_SEARCH_SCHEMA } from "./aggregate-tedis-memory";
import { SKILL_WORKFLOW_TOOLS } from "./aggregate-tedis-skill-workflows";
import {
	SKILL_WORKFLOW_HISTORY_LAYOUT_SPEC,
	SKILL_WORKFLOW_STATUS_LAYOUT_SPEC,
} from "./skill-read-schemas";
import { resolveToolRiskPolicy } from "./tool-risk-policy";
import {
	isMcpToolVisibleToCaller,
	resolveMcpToolRequiredScopes,
} from "@tedix/mcp-shared/auth/tool-scopes";

const env = {
	MCP_URL: "https://mcp.tedix.dev",
} as CloudflareEnv;

describe("aggregate Work Item write tools are fail-closed without the write scope", () => {
	const tools = buildAggregateTediTools(
		[
			{
				slug: "cto",
				namespace: "cto",
				runtimeKind: "agent",
				tediId: "cto-id",
			},
		],
		env,
	);
	const byId = new Map(tools.map((tool) => [tool.toolId, tool]));
	const SINGLE_WRITES = [
		"cto__create_work_item",
		"cto__update_work_item",
		"cto__cancel_work_item",
	];

	it("denies a scopeless caller and admits one holding the resolved scope (service transport bypasses)", () => {
		for (const id of SINGLE_WRITES) {
			const tool = byId.get(id)!;
			const [scope] = resolveMcpToolRequiredScopes(tool, "cto", undefined);
			// Authenticated but scopeless → fail-closed.
			expect(
				isMcpToolVisibleToCaller(tool, "cto", undefined, {
					authType: "oauth",
					scopes: [],
				}),
				id,
			).toBe(false);
			// Holds the resolved write scope → admitted.
			expect(
				isMcpToolVisibleToCaller(tool, "cto", undefined, {
					authType: "oauth",
					scopes: [scope!],
				}),
				id,
			).toBe(true);
			// Trusted service-binding transport bypasses the scope gate.
			expect(
				isMcpToolVisibleToCaller(tool, "cto", undefined, {
					authType: "service",
				}),
				id,
			).toBe(true);
		}
	});
});

describe("aggregate mailbox read tools", () => {
	const tools = buildAggregateTediTools(
		[
			{
				slug: "cto",
				namespace: "cto",
				runtimeKind: "agent",
				tediId: "cto-id",
			},
		],
		env,
	);
	const byId = new Map(tools.map((tool) => [tool.toolId, tool]));
	const EXPECTED: Record<string, { endpoint: string; paramMap: string[] }> = {
		cto__list_tedi_email_threads: {
			endpoint: "tediEmail/listInbox",
			paramMap: ["status", "unread", "query", "cursor", "limit"],
		},
		cto__read_tedi_email_thread: {
			endpoint: "tediEmail/readThread",
			paramMap: ["threadId"],
		},
		cto__search_tedi_email: {
			endpoint: "tediEmail/search",
			paramMap: ["query", "limit"],
		},
		cto__get_tedi_email_attachment: {
			endpoint: "tediEmail/getAttachment",
			paramMap: ["attachmentId", "maxBytes"],
		},
		cto__get_tedi_email_message_source: {
			endpoint: "tediEmail/getMessageSource",
			paramMap: ["messageId", "part", "maxBytes"],
		},
	};

	it("denies callers without the messaging read scope and admits its holders only", () => {
		for (const id of Object.keys(EXPECTED)) {
			const tool = byId.get(id)!;
			// Authenticated but scopeless → fail-closed.
			expect(
				isMcpToolVisibleToCaller(tool, "cto", undefined, {
					authType: "oauth",
					scopes: [],
				}),
				id,
			).toBe(false);
			// A neighbouring family grant does not substitute for messaging.read.
			expect(
				isMcpToolVisibleToCaller(tool, "cto", undefined, {
					authType: "oauth",
					scopes: ["mcp:tedis.read"],
				}),
				id,
			).toBe(false);
			expect(
				isMcpToolVisibleToCaller(tool, "cto", undefined, {
					authType: "oauth",
					scopes: ["mcp:messaging.read"],
				}),
				id,
			).toBe(true);
		}
	});
});

describe("search_memory tool input schema", () => {
	const schema = z.fromJSONSchema(
		MEMORY_SEARCH_SCHEMA as z.core.JSONSchema.JSONSchema,
	);

	it("accepts a valid search and hides the injected tediId", () => {
		expect(
			schema.safeParse({ query: "launch", factType: "decision" }).success,
		).toBe(true);
		expect(MEMORY_SEARCH_SCHEMA.properties).not.toHaveProperty("tediId");
	});

	it.each([
		["topK above 50", { query: "x", topK: 100 }],
		["minConfidence above 1", { query: "x", minConfidence: 2 }],
		["an unknown factType", { query: "x", factType: "bogus" }],
		["an empty query", { query: "" }],
	])("rejects %s", (_name, input) => {
		expect(schema.safeParse(input).success).toBe(false);
	});
});

it.each([
	{
		name: "get_skill_workflow_status",
		layout: SKILL_WORKFLOW_STATUS_LAYOUT_SPEC,
		validInput: { runId: "run-1" },
		invalidInput: {},
	},
	{
		name: "list_skill_workflow_history",
		layout: SKILL_WORKFLOW_HISTORY_LAYOUT_SPEC,
		validInput: { status: "completed" },
		invalidInput: { status: "unknown" },
	},
])("$name keeps its schema and its layout export", (testCase) => {
	const tool = SKILL_WORKFLOW_TOOLS.find(({ name }) => name === testCase.name)!;
	const schema = z.fromJSONSchema(
		tool.inputSchema as z.core.JSONSchema.JSONSchema,
	);

	expect(schema.safeParse(testCase.validInput).success).toBe(true);
	expect(schema.safeParse(testCase.invalidInput).success).toBe(false);
	expect(tool.layoutSpec).toBe(testCase.layout);
	expect(validateSpec(testCase.layout as never).valid).toBe(true);
});
