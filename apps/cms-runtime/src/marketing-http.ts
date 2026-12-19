import {
	serializeException,
	type SerializedException,
} from "@tedix/worker-kit/logger";

type MarketingFailureEvent =
	| "cms.marketing_rate_limit_storage_failed"
	| "cms.marketing_work_item_capture_failed"
	| "cms.marketing_catalog_unavailable";

type ExceptionTopology = {
	type: string;
	cause?: ExceptionTopology;
	errors?: ExceptionTopology[];
	truncated?: true;
};

const SAFE_EXCEPTION_TYPES = new Set([
	"Error",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"EvalError",
	"AggregateError",
	"DOMException",
	"NullThrown",
	"FunctionThrown",
	"ObjectThrown",
	"CircularCause",
	"TruncatedCause",
	"UninspectableThrown",
]);

export function logMarketingFailure(
	event: MarketingFailureEvent,
	error: unknown,
): void {
	const project = (exception: SerializedException): ExceptionTopology => ({
		type: SAFE_EXCEPTION_TYPES.has(exception.type)
			? exception.type
			: "UnknownThrown",
		...(exception.cause && { cause: project(exception.cause) }),
		...(exception.errors && { errors: exception.errors.map(project) }),
		...(exception.truncated && { truncated: true }),
	});
	console.error({
		component: "cms-runtime",
		event,
		exception: project(serializeException(error)),
	});
}

export function json(body: Record<string, unknown>, status = 200): Response {
	return Response.json(body, {
		status,
		headers: {
			"Cache-Control": "no-store",
			"Content-Type": "application/json",
		},
	});
}
