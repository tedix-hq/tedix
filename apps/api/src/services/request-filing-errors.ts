import { safeErrorClassification } from "../lib/safe-log-metadata";

/**
 * A row this pass can never file as chosen. Its message is fixed application
 * text, so it is safe to log and to store.
 */
export class RequestFilingRefusal extends Error {
	override name = "RequestFilingRefusal";
}

/** Only fixed application messages and classified Jev reasons reach logs. */
export class RequestFilingUnavailable extends Error {
	override name = "RequestFilingUnavailable";

	constructor(
		message:
			| "Request filing chooser unavailable"
			| "Request filing choice unavailable"
			| "Request filing brief unavailable",
		readonly reason?: string,
	) {
		super(message);
	}
}

export function requestFilingFailureMessage(error: unknown) {
	if (error instanceof RequestFilingUnavailable) return error.message;
	return (
		safeErrorClassification(error).messageClass?.join(", ") ?? "unclassified"
	);
}
