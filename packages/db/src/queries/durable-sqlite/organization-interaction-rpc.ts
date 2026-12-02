import type {
	WorkInteraction,
	WorkInteractionResponse,
} from "../../schema/work-factory";
import type { WorkInteractionDeliveryRow } from "../work-items/interaction-deliveries";

export type InteractionSnapshot = {
	interaction: WorkInteraction;
	children: {
		response: WorkInteractionResponse;
		delivery: WorkInteractionDeliveryRow | null;
	}[];
};

export type CoordinationResponse = {
	id: string;
	interactionId: string;
	expectedVersion: number;
	responderId: string;
	body: string;
	resolvesRequest: boolean;
	now: string;
};

/** Bound on responses (and their receipts) the organization store holds per request. */
export const PILOT_HISTORY_LIMIT = 100;

/** True when a stored response is an exact retry of this plain update. */
export function isCoordinationReplay(
	stored: WorkInteractionResponse,
	input: CoordinationResponse,
) {
	return (
		stored.interactionId === input.interactionId &&
		stored.resolvedRequestVersion === input.expectedVersion + 1 &&
		stored.responderType === "user" &&
		stored.responderId === input.responderId &&
		stored.responseKind === "coordination_update" &&
		stored.metadata.delivery === "none" &&
		stored.body === input.body &&
		stored.resolvesRequest === input.resolvesRequest
	);
}

export function isCoordinationPilotRequest(request: WorkInteraction) {
	return (
		request.kind === "coordination" &&
		request.targetType === "user" &&
		Object.entries(request.metadata).every(
			([key, value]) =>
				value === null &&
				(key === "blockerRouting" || key === "internalRouting"),
		)
	);
}

/**
 * A request whose history exceeds PILOT_HISTORY_LIMIT is outside the pilot:
 * read returns null and respond returns `{ outOfScope: true }`, and the caller
 * keeps using the shared store for that request.
 */
export interface OrganizationInteractionRuntime {
	organizationInteractionRead(
		orgId: string,
		interactionId: string,
	): Promise<InteractionSnapshot | null>;
	organizationInteractionRespond(
		orgId: string,
		input: CoordinationResponse,
	): Promise<
		| {
				outOfScope?: false;
				request: WorkInteraction;
				response: WorkInteractionResponse;
				replayed: boolean;
		  }
		| { outOfScope: true }
	>;
}
