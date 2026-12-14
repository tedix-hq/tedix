import { validateSpec } from "@json-render/core";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { TurnExecutionRestrictionSchema } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { EvaluationRequestSchema } from "@tedix/api-contract/schemas/evaluation-context";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import { describe, expect, it } from "vite-plus/test";
import { hydrateAggregateRuntimeKinds } from "../mcp-request-tedis";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { SKILL_WORKFLOW_TOOLS } from "./aggregate-tedis-skill-workflows";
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
