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

export interface OrganizationInteractionRuntime {
	organizationInteractionRead(
		orgId: string,
		interactionId: string,
	): Promise<InteractionSnapshot>;
	organizationInteractionRespond(
		orgId: string,
		input: CoordinationResponse,
	): Promise<{
		request: WorkInteraction;
		response: WorkInteractionResponse;
		replayed: boolean;
	}>;
}
