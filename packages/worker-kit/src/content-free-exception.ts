import { serializeException, type SerializedException } from "./logger";

export type ContentFreeException = {
	name: string;
	cause?: ContentFreeException;
	errors?: ContentFreeException[];
};

const safeExceptionNames = new Set([
	"Error",
	"AggregateError",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"DOMException",
	"NullThrown",
	"ObjectThrown",
	"CircularCause",
	"TruncatedCause",
	"UninspectableThrown",
	"stringThrown",
	"numberThrown",
	"booleanThrown",
	"undefinedThrown",
]);

/** Preserve the cause tree without messages, stacks or user-defined names. */
export function contentFreeException(error: unknown): ContentFreeException {
	const redact = (exception: SerializedException): ContentFreeException => ({
		name: safeExceptionNames.has(exception.type) ? exception.type : "Error",
		...(exception.cause && { cause: redact(exception.cause) }),
		...(exception.errors && { errors: exception.errors.map(redact) }),
	});
	return redact(serializeException(error));
}
