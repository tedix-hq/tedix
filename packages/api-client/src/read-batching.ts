import type { ClientContext } from "@orpc/client";
import type {
	StandardLinkOptions,
	StandardLinkPlugin,
	StandardLinkTransportInterceptorOptions,
} from "@orpc/client/standard";
import { BatchLinkPlugin } from "@orpc/client/plugins";
import {
	READ_BATCH_MAX_SIZE,
	READ_BATCH_PATH,
} from "@tedix/api-contract/utils/read-batch";
import type { FetchFunction } from "./client";

/** `@orpc/tanstack-query` names each call's operation under this symbol. */
const QUERY_OPERATION = Symbol.for("ORPC_TANSTACK_QUERY_OPERATION_CONTEXT");
/** Reads of one render start a few milliseconds apart. */
const COLLECT_MS = 5;
/** Answers from a server or proxy that does not take a batch from this caller. */
const REFUSED_STATUSES = new Set([400, 403, 404, 405, 413]);

class ReadBatchRefused extends Error {}

function isQuery(context: ClientContext): boolean {
	const operation: unknown = Reflect.get(context, QUERY_OPERATION);
	return (
		typeof operation === "object" &&
		operation !== null &&
		"type" in operation &&
		(operation.type === "query" || operation.type === "infinite")
	);
}

/**
 * Sends the queries that start together as one request, so a page does not
 * make the platform start an API copy for each of them. Every read keeps its
 * own answer, error and time limit, and arrives as soon as it is ready.
 * Writes and streams always travel alone.
 */
export function readBatching({
	path,
	timeoutMs,
	fetch,
	alone = [],
}: {
	path: `/${string}`;
	timeoutMs?: number;
	fetch: FetchFunction;
	/** Procedures, such as `apps/list`, that keep a request of their own. */
	alone?: readonly string[];
}): { plugins: StandardLinkPlugin<ClientContext>[]; fetch: FetchFunction } {
	const url = `${path}${READ_BATCH_PATH.slice("/rpc".length)}` as const;
	const separate = new Set(alone);
	let accepted = true;
	const batches = (
		options: StandardLinkTransportInterceptorOptions<ClientContext>,
	) =>
		accepted &&
		isQuery(options.context) &&
		!separate.has(options.path.join("/"));

	const eachRead: StandardLinkPlugin<ClientContext> = {
		name: "tedix-each-read",
		init(options: StandardLinkOptions<ClientContext>) {
			return {
				...options,
				transportInterceptors: [
					...(options.transportInterceptors ?? []),
					async (read) => {
						if (!batches(read)) return read.next();
						// The fetch timeout ends with the first answer of a batch.
						const controller = new AbortController();
						const caller = read.request.signal;
						const abort = () => controller.abort(caller?.reason);
						if (caller?.aborted) abort();
						else caller?.addEventListener("abort", abort, { once: true });
						const timer =
							timeoutMs === undefined
								? undefined
								: setTimeout(
										() =>
											controller.abort(
												new Error(`API request timed out after ${timeoutMs}ms`),
											),
										timeoutMs,
									);
						const { next, ...rest } = read;
						const send = () =>
							next({
								...rest,
								request: { ...read.request, signal: controller.signal },
							});
						try {
							return await send();
						} catch (error) {
							if (!(error instanceof ReadBatchRefused)) throw error;
							accepted = false;
							return await send();
						} finally {
							clearTimeout(timer);
							caller?.removeEventListener("abort", abort);
						}
					},
				],
			};
		},
	};

	return {
		plugins: [
			eachRead,
			new BatchLinkPlugin({
				groups: [{ condition: true, context: {} }],
				filter: batches,
				mode: "streaming",
				maxSize: READ_BATCH_MAX_SIZE,
				wait: COLLECT_MS,
				url,
			}),
		],
		fetch: async (input, init) => {
			const response = await fetch(input, init);
			const target = input instanceof Request ? input.url : String(input);
			if (
				REFUSED_STATUSES.has(response.status) &&
				new URL(target).pathname === url
			) {
				await response.body?.cancel();
				throw new ReadBatchRefused("The server takes these reads one by one");
			}
			return response;
		},
	};
}
