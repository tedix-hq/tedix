import { WorkerEntrypoint } from "cloudflare:workers";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { callApiRpc } from "../../src/lib/rpc";

const gatewayEvents = new Map<string, string[]>();
const apiEvents = new Map<string, string>();

export class Api extends WorkerEntrypoint {
	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/observe") {
			return Response.json(
				apiEvents.get(url.searchParams.get("run") ?? "") ?? null,
			);
		}
		const { json } = (await request.json()) as { json: { run: string } };
		apiEvents.set(json.run, "started");
		const finish = scheduler.wait(5_000, { signal: request.signal }).then(
			() => apiEvents.set(json.run, "timed out"),
			(error: unknown) => {
				if (!request.signal.aborted) throw error;
				apiEvents.set(json.run, "aborted");
			},
		);
		// Retain the observation even if workerd terminates the fetch invocation.
		this.ctx.waitUntil(finish);
		await finish;
		return Response.json({ json: {} });
	}
}

export default {
	async fetch(
		request: Request,
		env: { API_SERVICE: Fetcher; API_URL: string },
		ctx: ExecutionContext,
	): Promise<Response> {
		const url = new URL(request.url);
		const run = url.searchParams.get("run") ?? "";
		if (request.headers.get("Authorization") !== "Bearer fixture-read-scope") {
			return new Response(null, { status: 403 });
		}
		const observe = new URL("/observe", "https://api");
		observe.searchParams.set("run", run);
		if (url.pathname === "/observe") {
			const upstream = await env.API_SERVICE.fetch(observe.toString());
			return Response.json({
				gateway: gatewayEvents.get(run),
				api: await upstream.json(),
			});
		}

		const events: string[] = [];
		gatewayEvents.set(run, events);
		request.signal.addEventListener(
			"abort",
			() => events.push("request aborted"),
			{
				once: true,
			},
		);
		const server = createMcpServer({
			name: "disconnect-fixture",
			version: "1.0.0",
		});
		server.registerTool(
			"read_slow",
			{ inputSchema: {}, annotations: { readOnlyHint: true } },
			async (_, { mcpReq }) => {
				const { signal } = mcpReq;
				signal.addEventListener("abort", () => events.push("handler aborted"), {
					once: true,
				});
				const read = callApiRpc(
					env,
					"fixture/read",
					{ run },
					{
						signal,
						timeoutMs: 10_000,
					},
				);
				const finish = read.then(
					() => events.push("RPC completed"),
					(error: unknown) => {
						if (!signal.aborted) throw error;
						events.push("RPC aborted");
					},
				);
				// Keep the observer alive long enough to record the rejected RPC.
				ctx.waitUntil(finish);
				if (run === "after-notification") {
					while (
						(await (await env.API_SERVICE.fetch(observe.toString())).json()) !==
						"started"
					) {
						await scheduler.wait(10, { signal });
					}
					await mcpReq.notify({
						method: "notifications/progress",
						params: { progressToken: run, progress: 1 },
					});
				}
				await finish;
				return { content: [] };
			},
		);
		return mountMcp(server, request, { requiredClientExtensions: [] });
	},
};
