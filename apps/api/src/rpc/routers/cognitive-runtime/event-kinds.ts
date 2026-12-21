import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { TediRuntimeEventInsert } from "@tedix/db/queries/tedi-runtime-event-writes";
import { nonNullRecord, stringFromPayload } from "./runtime-event-normalize";

export type RuntimeEventKindDbCoversContract =
	TediRuntimeEvent["kind"] extends TediRuntimeEventInsert["kind"]
		? true
		: never;

export const runtimeEventKindDbCoversContract: RuntimeEventKindDbCoversContract = true;

export const WORKSTATION_EGRESS_EVENT_KINDS = new Set([
	"workstation.egress.allow",
	"workstation.egress.deny",
]);

export function isWorkstationEgressEventKind(kind: string): boolean {
	return WORKSTATION_EGRESS_EVENT_KINDS.has(kind);
}

export function workstationFromEgressEvent(event: TediRuntimeEvent) {
	const payload = nonNullRecord(event.payload) ?? {};
	const runtimeMetadata = nonNullRecord(event.runtime?.metadata) ?? {};
	const profileId =
		stringFromPayload(payload.profileId) ??
		stringFromPayload(runtimeMetadata.profileId);
	const workstationId =
		stringFromPayload(payload.workstationId) ??
		stringFromPayload(runtimeMetadata.workstationId) ??
		stringFromPayload(event.runtime?.externalId);
	if (profileId !== "general" || !workstationId) return null;
	return {
		profileId: "general" as const,
		workstationId,
		leaseId:
			stringFromPayload(payload.leaseId) ??
			stringFromPayload(runtimeMetadata.leaseId) ??
			null,
		sessionId:
			stringFromPayload(payload.sessionId) ??
			stringFromPayload(runtimeMetadata.sessionId) ??
			null,
		participantIds: [event.tediId],
	};
}
