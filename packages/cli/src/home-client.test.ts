import { describe, expect, test } from "bun:test";
import { TedixHomeClient } from "./home-client";
import { resolveCliDestructiveElicitation } from "./home-elicitation";
import { parseMcpResponsePayload } from "./home-payload";

describe("@tedix/cli home client helpers", () => {
	test.each([
		{ format: "JSON", wrap: (payload: string) => payload },
		{ format: "SSE", wrap: (payload: string) => `data: ${payload}\n\n` },
	])("invalid $format responses name the MCP method", ({ wrap }) => {
		const truncated = '{"result":';
		expect(() =>
			parseMcpResponsePayload(wrap(truncated), "tools/call"),
		).toThrow(`MCP tools/call returned invalid JSON: ${truncated}`);

		const longPayload = `${truncated}"${"a".repeat(120)}`;
		expect(() =>
			parseMcpResponsePayload(wrap(longPayload), "server/discover"),
		).toThrow(
			new Error(
				`MCP server/discover returned invalid JSON: ${longPayload.slice(0, 120)}`,
			),
		);
	});

	test.each([
		{ label: "a repeated cursor", pageLimit: 2, nextCursor: () => "same" },
		{
			label: "the 50-page cap",
			pageLimit: 50,
			nextCursor: (page: number) => `page-${page}`,
		},
	])(
		"conversation title lookup stops at $label",
		async ({ pageLimit, nextCursor }) => {
			let pages = 0;
			const client = new TedixHomeClient({
				fetch: async (_url, init) => {
					const body = JSON.parse(String(init?.body));
					if (body.method === "server/discover")
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							result: { supportedVersions: ["2026-07-28"] },
						});
					pages++;
					if (pages > pageLimit)
						throw new Error("Unexpected extra page request");
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							structuredContent: {
								found: false,
								nextCursor: nextCursor(pages),
							},
						},
					});
				},
				headers: {},
				url: "https://example.com/mcp",
			});

			expect(
				await client.readHomeConversationTitle("conversation"),
			).toBeUndefined();
			expect(pages).toBe(pageLimit);
		},
	);

	test("destructive elicitation accepts only an explicit call-local reason form", () => {
		expect(
			resolveCliDestructiveElicitation("operator cleanup", {
				params: {
					mode: "form",
					requestedSchema: {
						type: "object",
						properties: { reason: { type: "string" } },
					},
				},
			}),
		).toEqual({
			action: "accept",
			content: { reason: "operator cleanup" },
		});
		expect(
			resolveCliDestructiveElicitation(undefined, {
				params: {
					mode: "form",
					requestedSchema: { properties: { reason: {} } },
				},
			}),
		).toEqual({ action: "decline" });
		expect(
			resolveCliDestructiveElicitation("operator cleanup", {
				params: {
					mode: "url",
					requestedSchema: { properties: { reason: {} } },
				},
			}),
		).toEqual({ action: "decline" });
	});

	test("an unapproved modern call cannot borrow a concurrent flagged call's reason", async () => {
		let release!: () => void;
		let started!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = new Promise<void>((resolve) => {
			started = resolve;
		});
		const calls: Record<string, unknown>[] = [];
		const client = new TedixHomeClient({
			fetch: async (_url, init) => {
				const body = JSON.parse(String(init?.body));
				if (body.method === "server/discover")
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { supportedVersions: ["2026-07-28"] },
					});
				calls.push(body.params);
				if (
					body.params.arguments.code === "approved" &&
					!body.params.inputResponses
				) {
					started();
					await blocked;
				}
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: body.params.inputResponses
						? { structuredContent: { archived: true } }
						: {
								resultType: "input_required",
								requestState: "signed-state",
								inputRequests: {
									approval: {
										method: "elicitation/create",
										params: {
											mode: "form",
											requestedSchema: {
												properties: { reason: { type: "string" } },
											},
										},
									},
								},
							},
				});
			},
			headers: {},
			url: "https://example.com/mcp",
		});
		try {
			const approved = client.runCodeWithDestructiveApproval(
				"approved",
				"archive scratch",
			);
			await pending;
			await expect(client.runCode("unapproved")).rejects.toThrow(
				"MCP_INPUT_REQUIRED",
			);
			release();
			await expect(approved).resolves.toEqual({ archived: true });
			expect(
				calls.filter(
					(params) =>
						(params.arguments as { code: string }).code === "unapproved",
				),
			).toHaveLength(1);
			expect(calls[2]).toMatchObject({
				requestState: "signed-state",
				inputResponses: {
					approval: {
						action: "accept",
						content: { reason: "archive scratch" },
					},
				},
			});
		} finally {
			release();
			await client.close();
		}
	});
});
