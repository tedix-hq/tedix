import { OpenAPIHandler } from "@orpc/openapi/fetch";
import type { Router } from "@orpc/server";
import type { Hono } from "hono";
import { isPublicProcedure } from "../rpc/openapi-filter";
import { type BaseContext, createContext } from "../rpc/orpc";
import {
	clientInterceptors,
	handlerPlugins,
	withResponseMetadata,
} from "./rpc-routes";

export function registerPublicRestRoutes(
	app: Hono<{ Bindings: CloudflareEnv }>,
	router: Router<BaseContext>,
) {
	// Building the REST route table walks the full lazy router tree. Defer it
	// until /v1/* is requested so RPC traffic never pays that per-isolate cost.
	let openApiHandler: OpenAPIHandler<BaseContext> | undefined;
	const getOpenApiHandler = () =>
		(openApiHandler ??= new OpenAPIHandler(router, {
			plugins: handlerPlugins,
			clientInterceptors,
			filter: isPublicProcedure,
		}));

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
