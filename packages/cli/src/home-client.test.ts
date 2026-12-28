import { describe, expect, test } from "bun:test";
import { LOCAL_TEDIX_MCP_URL } from "./gateway-urls";
import { TedixHomeClient } from "./home-client";
import { readHomeRun, readHomeRunSummary } from "./home-client-home-api";
import { parseMcpResponsePayload } from "./home-client-request";
import { resolveCliDestructiveElicitation } from "./home-elicitation";
import { summarizeHomePayload } from "./home-payload";

describe("@tedix/cli home client helpers", () => {
	test.each<{ headers: Record<string, string>; expectedHost: string }>([
		{ headers: {}, expectedHost: "tedix-unified.mcp.tedix.tech" },
		{
			headers: { "X-Tedix-Host": "custom.example.com" },
			expectedHost: "custom.example.com",
		},
	])(
		"routes loopback requests to $expectedHost",
		async ({ headers, expectedHost }) => {
			const client = new TedixHomeClient({
				url: LOCAL_TEDIX_MCP_URL,
				headers,
				fetch: async (_url, init) =>
					Response.json({
						result: new Headers(init?.headers).get("X-Tedix-Host"),
					}),
			});

			expect(await client.discoverProtocol()).toBe(expectedHost);
		},
	);

	test("summarizes the Home rejection when a direct work order says approved", () => {
		const summary = summarizeHomePayload({
			run: {
				id: "home-run-1",
				status: "canceled",
				metadata: {
					delegationWorkOrder: {
						status: "approved",
						objective: "Direct objective",
					},
					homeDelegation: {
						resolutionStatus: "rejected",
						workOrder: { status: "rejected", objective: "Home objective" },
					},
				},
			},
		});

		expect(summary?.delegationStatus).toBe("rejected");
		expect(summary?.delegationObjective).toBe("Home objective");
		expect(summary?.approvedDelegationWorkOrder).toBeUndefined();
	});

	test("reads a large Home run back whole instead of returning its preview", async () => {
		const run = { id: "run-1", status: "completed", childRunId: "child-1" };
		const client = {
			async callTool(_tool: string, args: Record<string, unknown>) {
				return String(args.code).includes("read_result")
					? { result: { value: { run }, complete: true } }
					: {
							result: {
								__tedix_result_handle: true,
								handle: "stored-1",
								preview: '{"run":',
							},
						};
			},
		};

		const payload = await readHomeRun.call(client, "run-1");
		expect(summarizeHomePayload(payload)?.childRunId).toBe("child-1");
	});

	test("reports a compact Home read error without retrying as a full read", async () => {
		const failure = new Error("Cannot read the requested view");
		const calls: unknown[] = [];
		const client = {
			async callTool(_tool: string, args: Record<string, unknown>) {
				calls.push(args.code);
				throw failure;
			},
		};

		await expect(readHomeRunSummary.call(client, "run-1")).rejects.toBe(
			failure,
		);
		expect(calls).toEqual([expect.stringContaining('"view":"compact"')]);
	});

	test("event streams discover the protocol and send the trace in headers and metadata", async () => {
		const event = {
			eventId: "event-1",
			name: "work.item.commented",
			timestamp: "2026-12-18T00:00:00Z",
			data: {},
		};
		const subscription = { name: event.name, arguments: {}, cursor: "start" };
		const frame = { subscription, cursor: "next", events: [event] };
		const methods: string[] = [];
		const client = new TedixHomeClient({
			fetch: async (_url, init) => {
				const request = JSON.parse(String(init?.body));
				methods.push(request.method);
				const traceparent = new Headers(init?.headers).get("traceparent");
				expect(traceparent).toBeTruthy();
				expect(request.params._meta.traceparent).toBe(traceparent);
				if (request.method === "server/discover")
					return Response.json({
						result: { supportedVersions: ["2026-07-28"] },
					});
				expect(request.params.subscriptions).toEqual([subscription]);
				return new Response(
					`data: ${JSON.stringify({ method: "notifications/events", params: frame })}\n\n`,
					{ headers: { "Content-Type": "text/event-stream" } },
				);
			},
			headers: {},
			url: "https://example.com/mcp",
		});

		const stream = await client.openEventStream([subscription]);
		if (!stream) throw new Error("Expected an MCP event stream");
		const frames = [];
		for await (const received of stream) frames.push(received);
		expect(frames).toEqual([
			{
				...frame,
				subscription: { name: event.name, arguments: {} },
				hasMore: false,
			},
		]);
		expect(methods).toEqual(["server/discover", "events/stream"]);
	});

	test("invalid JSON and SSE responses identify the method with a bounded payload excerpt", () => {
		expect(() => parseMcpResponsePayload('{"result":', "tools/call")).toThrow(
			/tools\/call.*invalid JSON.*\{"result":/,
		);
		const excerpt = '{"result":"'.padEnd(120, "a");
		expect(() =>
			parseMcpResponsePayload(
				`data: ${excerpt}overflow\n\n`,
				"server/discover",
			),
		).toThrow(new RegExp(`server/discover.*invalid JSON.*${excerpt}$`));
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

	test("destructive elicitation declines a URL request even with a reason", () => {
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
