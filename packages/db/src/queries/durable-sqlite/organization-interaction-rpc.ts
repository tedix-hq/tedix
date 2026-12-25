import type {
	WorkInteraction,
	WorkInteractionResponse,
} from "../../schema/work-interactions";
import type { WorkInteractionDeliveryRow } from "../work-items/interaction-deliveries";

/**
 * The workspace runtime that holds this organization's Work, or undefined
 * where the runtime is not installed and Work stays in the shared store.
 */
export function organizationStoreRuntime<Runtime extends object>(
	bindings: object,
	orgId: string,
): Runtime | undefined {
	const { WORKSPACE_RUNTIME } = bindings as { WORKSPACE_RUNTIME?: Runtime };
	return orgId ? WORKSPACE_RUNTIME : undefined;
}

/** Work uses the organization store wherever the workspace runtime is installed. */
export function usesOrganizationStore(bindings: object, orgId: string) {
	return Boolean(organizationStoreRuntime(bindings, orgId));
}

export type InteractionSnapshot = {
	interaction: WorkInteraction;
	children: {
		response: WorkInteractionResponse;
		delivery: WorkInteractionDeliveryRow | null;
	}[];
};

/**
 * What changes when the shared copy of one request changes. Responses are
 * append-only and receipts change only through an upsert that sets
 * `updatedAt`, so equal heads mean equal histories.
 */
export type InteractionSyncHead = {
	interaction: WorkInteraction;
	responseCount: number;
	/** The response at the highest request version, if any. */
	latestResponseId: string | null;
	deliveryCount: number;
	deliveryUpdatedAt: string | null;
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

/** Response history page, ordered by (respondedAt, id) like the shared read. */
export type InteractionHistoryPage = {
	limit: number;
	after?: { at: string; id: string };
};

export type InteractionHistory = {
	interaction: WorkInteraction;
	responses: WorkInteractionResponse[];
	/** Receipts for the responses on this page. */
	deliveries: WorkInteractionDeliveryRow[];
};

/** Largest page the organization store returns in one read. */
export const INTERACTION_HISTORY_PAGE_LIMIT = 201;

/** Same stored response, compared by the fields both stores keep exactly. */
export function sameCoordinationResponse(
	a: WorkInteractionResponse,
	b: WorkInteractionResponse,
) {
	return (
		a.id === b.id &&
		a.orgId === b.orgId &&
		a.interactionId === b.interactionId &&
		a.resolvedRequestVersion === b.resolvedRequestVersion &&
		a.resolutionFence === b.resolutionFence &&
		a.responderType === b.responderType &&
		a.responderId === b.responderId &&
		a.responseKind === b.responseKind &&
		a.body === b.body &&
		Boolean(a.resolvesRequest) === Boolean(b.resolvesRequest)
	);
}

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
 * The organization's store for coordination requests. Every call first
 * brings the store level with the shared store (finishing an interrupted
 * publication, then adopting or restoring history page by page), so history
 * of any length stays readable. A response returns only after the shared
 * store holds it and its delivery receipt.
 */
export interface OrganizationInteractionRuntime {
	organizationInteractionRead(
		orgId: string,
		interactionId: string,
		page: InteractionHistoryPage,
	): Promise<InteractionHistory>;
	organizationInteractionRespond(
		orgId: string,
		input: CoordinationResponse,
	): Promise<{
		request: WorkInteraction;
		response: WorkInteractionResponse;
		replayed: boolean;
	}>;
}
