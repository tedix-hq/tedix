import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { TediRuntimeEventInsert } from "@tedix/db/queries/tedi-runtime-event-writes";
import { nonNullRecord } from "./runtime-event-normalize";
import { optionalString } from "@tedix/worker-kit/text";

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
		optionalString(payload.profileId) ??
		optionalString(runtimeMetadata.profileId);
	const workstationId =
		optionalString(payload.workstationId) ??
		optionalString(runtimeMetadata.workstationId) ??
		optionalString(event.runtime?.externalId);
	if (profileId !== "general" || !workstationId) return null;
	return {
		profileId: "general" as const,
		workstationId,
		leaseId:
			optionalString(payload.leaseId) ??
			optionalString(runtimeMetadata.leaseId) ??
			null,
		sessionId:
			optionalString(payload.sessionId) ??
			optionalString(runtimeMetadata.sessionId) ??
			null,
		participantIds: [event.tediId],
	};
}
