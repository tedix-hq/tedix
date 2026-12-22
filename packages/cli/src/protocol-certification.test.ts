import { describe, expect, test } from "bun:test";
import { TedixHomeClient } from "./home-client";

const MODERN = "2026-07-28";
const TASKS = "io.modelcontextprotocol/tasks";
const TASK_TIME = "2026-08-30T00:00:00.000Z";
const taskBase = (taskId: string) => ({
	taskId,
	createdAt: TASK_TIME,
	lastUpdatedAt: TASK_TIME,
	ttlMs: null,
});

describe("CLI MCP protocol certification", () => {
	test("covers modern discovery, resources, MRTR, Tasks, and binding headers", async () => {
		const toolCalls: unknown[] = [];
		let discovered = false;
		let taskPolls = 0;
		const fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			const body = JSON.parse(String(init?.body)) as {
				method: string;
				params: Record<string, unknown>;
				id: string;
			};
			const headers = new Headers(init?.headers);
			expect(headers.get("MCP-Protocol-Version")).toBe(MODERN);
			expect(headers.get("Mcp-Method")).toBe(body.method);
			expect(headers.get("Authorization")).toBe("Bearer certification");
			expect(body.params._meta).toMatchObject({
				"io.modelcontextprotocol/protocolVersion": MODERN,
				"io.modelcontextprotocol/clientCapabilities": {
					extensions: { [TASKS]: {} },
					elicitation: { form: {} },
				},
			});
			if (!discovered) expect(body.method).toBe("server/discover");
			let result: unknown;
			if (body.method === "server/discover") {
				discovered = true;
				result = {
					supportedVersions: [MODERN],
					capabilities: { resources: {}, extensions: { [TASKS]: {} } },
				};
			} else if (body.method === "resources/read") {
				expect(headers.get("Mcp-Name")).toBe("skill://certification");
				result = { contents: [{ uri: body.params.uri, text: "certified" }] };
			} else if (body.method === "tools/call") {
				const name = body.params.name;
				toolCalls.push(name);
				const args = body.params.arguments as
					| Record<string, unknown>
					| undefined;
				if (name === "code" && args?.code === "governed") {
					if (body.params.inputResponses) {
						expect(body.params).toMatchObject({
							requestState: "signed-state",
							inputResponses: {
								approval: {
									action: "accept",
									content: { reason: "protocol certification" },
								},
							},
						});
						result = { structuredContent: { governed: true } };
					} else {
						result = {
							resultType: "input_required",
							requestState: "signed-state",
							inputRequests: {
								approval: {
									method: "elicitation/create",
									params: {
										mode: "form",
										requestedSchema: { properties: { reason: {} } },
									},
								},
							},
						};
					}
				} else {
					result = {
						resultType: "task",
						...taskBase("task-cert"),
						status: "working",
					};
				}
			} else if (body.method === "tasks/get") {
				expect(headers.get("Mcp-Name")).toBe("task-cert");
				taskPolls++;
				result =
					taskPolls === 1
						? {
								resultType: "complete",
								...taskBase("task-cert"),
								status: "working",
								pollIntervalMs: 1,
							}
						: {
								resultType: "complete",
								...taskBase("task-cert"),
								status: "completed",
								result: { structuredContent: { task: "complete" } },
							};
			} else throw new Error(`Unexpected method: ${body.method}`);
			return Response.json({ jsonrpc: "2.0", id: body.id, result });
		};
		const client = new TedixHomeClient({
			fetch,
			headers: { Authorization: "Bearer certification" },
			url: "https://cert-unified.mcp.tedix.dev/mcp",
		});

		await expect(client.readResource("skill://certification")).resolves.toEqual(
			{
				contents: [{ uri: "skill://certification", text: "certified" }],
			},
		);
		await expect(
			client.runCodeWithDestructiveApproval(
				"governed",
				"protocol certification",
			),
		).resolves.toEqual({ governed: true });
		await expect(client.callTool("async_cert", {})).resolves.toEqual({
			task: "complete",
		});
		await client.close();

		expect(toolCalls).toEqual(["code", "code", "async_cert"]);
	});
});
