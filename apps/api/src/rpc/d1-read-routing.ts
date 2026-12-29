import { getOpenAPIMeta } from "@orpc/openapi";
import type { AnyProcedure } from "@orpc/server";
import type { BaseContext } from "./context";

/**
 * Records the matched procedure and its read policy before logging and auth.
 */
export function withD1ReadRouting(options: {
	context: BaseContext;
	procedure: AnyProcedure;
	path: readonly string[];
	next: () => Promise<unknown>;
}) {
	const method = getOpenAPIMeta(options.procedure)?.method;
	options.context.dbReadOnly = method === "GET" || method === "HEAD";
	options.context.procedurePath = options.path.join(".");
	return options.next();
}
