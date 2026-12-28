import type { HomeChildRunStatus } from "@tedix/api-contract/schemas/kernel-child-runs";
import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { nonNullRecord, numberFromPayload } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

type WorkstationProcessOutcomeFromArtifact = {
	eventType: string;
	preview: string;
	status: Extract<HomeChildRunStatus, "completed" | "failed" | "canceled">;
};

function workstationProcessTerminalStatus(
	eventType: string | undefined,
	metadata: Record<string, unknown> | undefined,
): WorkstationProcessOutcomeFromArtifact["status"] | null {
	if (eventType === "workstation.process.completed") return "completed";
	if (eventType === "workstation.process.failed") return "failed";
	if (eventType === "workstation.process.timed_out") return "failed";
	if (eventType === "workstation.process.canceled") return "canceled";
	if (
		metadata &&
		(metadata.source === "workstation_process" ||
			metadata.subKind === "workstation_process")
	) {
		if (metadata.canceled === true) return "canceled";
		if (metadata.timedOut === true) return "failed";
		const exitCode = numberFromPayload(metadata.exitCode);
		if (exitCode === 0) return "completed";
		if (exitCode !== undefined) return "failed";
	}
	return null;
}

export function workstationProcessOutcomeFromArtifactEvent(
	row: TediRuntimeEventRow,
): WorkstationProcessOutcomeFromArtifact | null {
	if (row.kind !== "artifact.created") return null;
	const payload = nonNullRecord(row.payload);
	const artifact = nonNullRecord(payload?.artifact);
	const metadata =
		nonNullRecord(artifact?.metadata) ?? nonNullRecord(payload?.metadata);
	const eventType =
		optionalString(metadata?.eventType) ?? optionalString(payload?.eventType);
	const status = workstationProcessTerminalStatus(eventType, metadata);
	if (!status) return null;
	const processId =
		optionalString(metadata?.processId) ?? optionalString(payload?.processId);
	const artifactName = optionalString(artifact?.name);
	const detail = processId
		? `process ${processId}`
		: artifactName
			? `artifact ${artifactName}`
			: "workstation process";
	const outcome =
		status === "completed"
			? "completed"
			: status === "canceled"
				? "canceled"
				: eventType === "workstation.process.timed_out"
					? "timed out"
					: "failed";
	return {
		eventType: eventType ?? `workstation.process.${outcome}`,
		preview: `Workstation ${detail} ${outcome}; subprocess artifact evidence is available.`,
		status,
	};
}
