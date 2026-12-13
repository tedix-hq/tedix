import { ORPCError } from "@orpc/client";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { RPCHandler } from "@orpc/server/fetch";
import {
	RequestLimitHandlerPlugin,
	RethrowHandlerPlugin,
} from "@orpc/server/plugins";
import { D1_BOOKMARK_HEADER } from "@tedix/db/client";
import type { Hono } from "hono";
import { enrichInputValidationError } from "../rpc/input-validation-error";
import { withD1ReadRouting } from "../rpc/d1-read-routing";
import { isPublicProcedure } from "../rpc/openapi-filter";
import { type BaseContext, createContext, logProcedureCall } from "../rpc/orpc";
import { apiRouter } from "../rpc/routers/index";

const handlerPlugins = [
	new RequestLimitHandlerPlugin({ maxBodySize: 10 * 1024 * 1024 }),
	new RethrowHandlerPlugin({
		filter: (error: unknown) => !(error instanceof ORPCError),
	}),
];

// Client interceptors wrap input validation, so they can enrich field errors
// while preserving data.issues for structured consumers.
const clientInterceptors = [
	withD1ReadRouting,
	// Wrap validation so logging also covers permission and input rejections.
	(options: {
		context: BaseContext;
		path: readonly string[];
		input: unknown;
		next: () => Promise<unknown>;
	}) => logProcedureCall(options),
	async (options: { next: () => Promise<unknown> }) => {
		try {
			return await options.next();
		} catch (error) {
			throw enrichInputValidationError(error);
		}
	},
];

const rpcHandler = new RPCHandler(apiRouter, {
	plugins: handlerPlugins,
	clientInterceptors,
});

// Building the REST route table walks the full lazy router tree. Defer it
// until /v1/* is requested so RPC traffic never pays that per-isolate cost.
let openApiHandlerInstance: OpenAPIHandler<BaseContext> | undefined;
function getOpenApiHandler(): OpenAPIHandler<BaseContext> {
	openApiHandlerInstance ??= new OpenAPIHandler(apiRouter, {
		plugins: handlerPlugins,
		clientInterceptors,
		filter: isPublicProcedure,
	});
	return openApiHandlerInstance;
}

function withResponseMetadata(
	response: Response,
	context: BaseContext,
): Response {
	const bookmark = context.dbBookmark?.();
	const metrics = context.dbMetrics;
	const timing = [
		...(context.serverTiming ?? []),
		...(metrics
			? [`db;desc="queries=${metrics.queries} rows=${metrics.rowsRead}"`]
			: []),
	];
	const headers = new Headers(response.headers);
	headers.set(
		D1_BOOKMARK_HEADER,
		bookmark ?? context.headers?.get(D1_BOOKMARK_HEADER) ?? "",
	);
	if (timing.length) headers.append("Server-Timing", timing.join(", "));
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export function registerRpcRoutes(app: Hono<{ Bindings: CloudflareEnv }>) {
	/**
	 * oRPC handler - serves type-safe procedures through the oRPC RPC protocol
	 *
	 * Examples (RPCLink sends POST for every procedure):
	 * - POST /rpc/apps/list
	 * - POST /rpc/apps/get
	 * - POST /rpc/appAdapters/list
	 * - POST /rpc/appAdapters/update
	 * - POST /rpc/listings/search
	 */
	app.all("/rpc/*", async (c) => {
		const startedAt = performance.now();
		// Create base context. Authentication/authorization is procedure-specific.
		const context = createContext(
			c.req.raw,
			c.env,
			c.executionCtx.waitUntil.bind(c.executionCtx),
		);

		const { matched, response } = await rpcHandler.handle(c.req.raw, {
			prefix: "/rpc",
			context,
		});

		if (!matched) {
			return withResponseMetadata(await c.notFound(), context);
		}

		// Includes context, lazy router loading, auth and the handler, through
		// response headers. The response body may still be streaming.
		(context.serverTiming ??= []).push(
			`api-rpc;dur=${(performance.now() - startedAt).toFixed(1)}`,
		);
		return withResponseMetadata(response, context);
	});

	// =============================================================================
	// REST API ROUTES (External - /v1/*)
	// =============================================================================

	/**
	 * External REST API handler - serves OpenAPI-compliant endpoints
	 *
	 * Examples:
	 * - GET  /v1/apps              → List apps
	 * - GET  /v1/apps/{id}         → Get app by ID
	 * - POST /v1/apps              → Create app
	 * - GET  /v1/listings/search   → Search listings
	 *
	 * Only procedures accepted by `isPublicProcedure` are reachable here.
	 */
	app.all("/v1/*", async (c) => {
		// Create base context. Authentication/authorization is procedure-specific.
		const context = createContext(
			c.req.raw,
			c.env,
			c.executionCtx.waitUntil.bind(c.executionCtx),
		);

		const { matched, response } = await getOpenApiHandler().handle(c.req.raw, {
			prefix: "/v1",
			context,
		});

		if (!matched) {
			return withResponseMetadata(
				c.json(
					{
						error: "Not Found",
						message: `No matching endpoint for ${c.req.method} ${c.req.path}`,
						docs: "/docs",
					},
					404,
				),
				context,
			);
		}

		return withResponseMetadata(response, context);
	});
}
