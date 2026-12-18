import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { normalizeOpenApiExternalArgs } from "./openapi-args";
import { applyInputSchemaDefaults } from "@tedix/mcp-shared/schema-normalization";
import {
	jsonSchemaToInputSchema,
	ToolOutputSchemaMismatchError,
	validateStructuredContentAgainstOutputSchema,
	withoutUndeclaredUpstreamFields,
} from "./schema";

describe("validateStructuredContentAgainstOutputSchema", () => {
	const outputSchema: ToolJsonSchema = {
		type: "object",
		properties: {
			success: { type: "boolean" },
			items: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string" },
						count: { type: "integer" },
					},
					required: ["id", "count"],
					additionalProperties: false,
				},
			},
		},
		required: ["success", "items"],
		additionalProperties: false,
	};

	it("rejects structuredContent that violates outputSchema", () => {
		let thrown: unknown;
		try {
			validateStructuredContentAgainstOutputSchema(
				outputSchema,
				{
					success: true,
					items: [{ id: "market-a", count: "secret-2" }],
				},
				"invalid_tool",
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(ToolOutputSchemaMismatchError);
		expect((thrown as ToolOutputSchemaMismatchError).failure).toEqual({
			path: "#/items/0/count",
			keyword: "type",
		});
	});

	it("drops top-level fields a closed upstream snapshot does not declare", () => {
		const projected = withoutUndeclaredUpstreamFields(outputSchema, {
			success: true,
			items: [],
			lane: "instant",
		});
		expect(projected).toEqual({
			structuredContent: { success: true, items: [] },
			dropped: ["lane"],
		});
		expect(() =>
			validateStructuredContentAgainstOutputSchema(
				outputSchema,
				projected.structuredContent,
				"upstream_tool",
			),
		).not.toThrow();
		expect(() =>
			validateStructuredContentAgainstOutputSchema(
				outputSchema,
				{ success: true, items: [], lane: "instant" },
				"upstream_tool",
			),
		).toThrow(
			expect.objectContaining({
				failure: { path: "#/lane", keyword: "additionalProperties" },
			}),
		);
	});
});

describe("jsonSchemaToInputSchema", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const pageSizeSchema: ToolJsonSchema = {
		type: "object",
		properties: {
			limit: { type: "integer", enum: [10, 20, 50, 100] },
		},
	};

	it("passes invalid upstream args through and logs only the failure path and keyword", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const schema = jsonSchemaToInputSchema(pageSizeSchema, {
			toolId: "upstream_list",
			lenient: true,
		});
		const args = { limit: 5 };

		expect(await schema["~standard"].validate(args)).toEqual({ value: args });
		expect(warn.mock.calls).toEqual([
			[
				'[toolInput] "upstream_list" args failed schema validation (lenient upstream pass-through)',
				{ path: "#/limit", keyword: "enum" },
			],
		]);
	});

	it("invalid args for a config-driven tool return the SEP-1303 structured tool result on the wire", async () => {
		// End-to-end through the same seam production uses: D1 JSON Schema →
		// jsonSchemaToInputSchema → createMcpServer().registerTool → mountMcp.
		const server = createMcpServer({ name: "sep1303-test", version: "0.0.1" });
		server.registerTool(
			"native_list",
			{
				description: "List things",
				inputSchema: jsonSchemaToInputSchema(pageSizeSchema, {
					toolId: "native_list",
					lenient: false,
				}),
			},
			async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		);

		const res = await mountMcp(
			server,
			new Request("https://test.local/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "native_list", arguments: { limit: 5 } },
				}),
			}),
			// Presence of `requiredClientExtensions` pins the hand-rolled engine —
			// the one production apps/mcp mounts (its options are extension-shaped);
			// a simple-shaped mount dispatches to the SDK's createMcpHandler, whose
			// legacy leg frames the response as SSE.
			{ requiredClientExtensions: [] },
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			error?: unknown;
			result?: {
				isError?: boolean;
				content: Array<{ text: string }>;
				structuredContent?: {
					error: string;
					tool: string;
					issues: Array<{ message: string }>;
				};
				_meta?: Record<string, unknown>;
			};
		};
		// Tool Execution Error (isError result), never JSON-RPC -32602.
		expect(body.error).toBeUndefined();
		expect(body.result?.isError).toBe(true);
		expect(body.result?.content[0]?.text).toMatch(
			/^Input validation error: Invalid arguments for tool native_list: /,
		);
		expect(body.result?.structuredContent).toMatchObject({
			error: "input_validation_error",
			tool: "native_list",
		});
		expect(body.result?.structuredContent?.issues[0]?.message).toBeTruthy();
		expect(body.result?._meta?.["com.tedix/error"]).toBe(
			"input_validation_error",
		);
	});
});
