import { RPCHandler } from "@orpc/server/fetch";
import { BatchHandlerPlugin } from "@orpc/server/plugins";
import { READ_BATCH_MAX_SIZE } from "@tedix/api-contract/utils/read-batch";

const PROCEDURE_PATH = /\/rpc((?:\/[A-Za-z0-9_-]+){2,})$/;
/** Names a tool call for the audit log and grants nothing (`rpc/os-audit.ts`). */
const WEBMCP_INVOCATION_HEADER = "x-tedix-webmcp-invocation";
const ANSWER_HEADERS = ["content-type", "content-disposition", "retry-after"];

interface BatchContext {
	batch: Request;
	serve: (request: Request) => Promise<Response>;
}

const refused = (status: number, body: string) => ({
	matched: true as const,
	response: { status, headers: {}, body },
});

/**
 * Splits a batch into ordinary requests and streams each answer back when it
 * is ready. Each read goes through the API's whole entry again, so its rate
 * limit, access check, database connection and logs are its own.
 */
const handler = new RPCHandler<BatchContext>(
	{},
	{
		plugins: [
			new BatchHandlerPlugin({
				maxSize: READ_BATCH_MAX_SIZE,
				// Cloudflare compresses JSON with status 200, not 207 or the batch
				// type. The client finds the frames by the `standard-server` header.
				successStatus: 200,
				headers: { "content-type": "application/json" },
			}),
		],
		routingInterceptors: [
			async ({ request, context: { batch, serve } }) => {
				const path = PROCEDURE_PATH.exec(request.url)?.[1];
				if (!path || request.method !== "POST")
					return refused(400, "A batch carries only procedure calls");
				// The OS proxy strips forged identity headers from the batch itself.
				// It cannot see the headers written inside, so those are not used.
				const headers = new Headers(batch.headers);
				for (const name of [
					"orpc-batch",
					"content-length",
					"content-encoding",
					"transfer-encoding",
					"standard-server",
				])
					headers.delete(name);
				const invocation = request.headers[WEBMCP_INVOCATION_HEADER];
				if (typeof invocation === "string")
					headers.set(WEBMCP_INVOCATION_HEADER, invocation);
				const input = await request.resolveBody();
				const response = await serve(
					new Request(new URL(`/rpc${path}`, batch.url), {
						method: "POST",
						headers,
						body: input === undefined ? null : JSON.stringify(input),
						signal: request.signal,
					}),
				);
				const type = response.headers.get("content-type");
				if (type?.startsWith("text/event-stream")) {
					await response.body?.cancel();
					return refused(400, "A stream needs a request of its own");
				}
				const answer: Record<string, string> = {};
				for (const name of ANSWER_HEADERS) {
					const value = response.headers.get(name);
					if (value !== null) answer[name] = value;
				}
				return {
					matched: true,
					response: {
						status: response.status,
						headers: answer,
						body: !response.body
							? undefined
							: type?.startsWith("application/json")
								? await response.json()
								: await response.blob(),
					},
				};
			},
		],
	},
);

export async function serveReadBatch(
	batch: Request,
	serve: BatchContext["serve"],
): Promise<Response> {
	if (!batch.headers.has("orpc-batch"))
		return new Response("Not a batch", { status: 400 });
	const { response } = await handler.handle(batch, {
		context: { batch, serve },
	});
	return response ?? new Response("Not a batch", { status: 400 });
}
