import { isRecord } from "@tedix/api-contract/utils/is-record";
import { InteractionEventError } from "./mcp-events-errors";

export const INTERACTION_EVENT_UUID =
	/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function interactionEventTarget(value: unknown): {
	organizationId: string;
	requestId: string;
} {
	if (
		!isRecord(value) ||
		Object.keys(value).some(
			(k) => !["organization_id", "request_id"].includes(k),
		) ||
		typeof value.organization_id !== "string" ||
		!INTERACTION_EVENT_UUID.test(value.organization_id) ||
		typeof value.request_id !== "string" ||
		!INTERACTION_EVENT_UUID.test(value.request_id)
	)
		throw InteractionEventError.invalidParams(
			"Choose an exact organization and Interaction UUID",
		);
	return {
		organizationId: value.organization_id.toLowerCase(),
		requestId: value.request_id.toLowerCase(),
	};
}
