import { fields, nestedId } from "./os-audit-extract";
import type { OsAuditFrame } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

export const inputWorkspaceId = ({ input }: OsAuditFrame) =>
	optionalString(input.workspaceId);
export const outputWorkspaceId = ({ output }: OsAuditFrame) =>
	nestedId(output, "workspace");
export const outputResourceId = ({ output }: OsAuditFrame) =>
	optionalString(output.resourceId);
export const outputResourceRecordId = ({ output }: OsAuditFrame) =>
	nestedId(output, "resource");
export const inputTediId = ({ input }: OsAuditFrame) =>
	optionalString(input.tediId);
export const outputProjectLinkId = ({ output }: OsAuditFrame) =>
	nestedId(output, "link");

export const workspaceNameMetadata = ({ output }: OsAuditFrame) => ({
	name: fields(output.workspace).name,
});

const WORKSPACE_UPDATE_FIELDS = [
	"name",
	"description",
	"visibility",
	"ownerUserId",
] as const;

// Audit middleware sees input before validation. Only record keys allowed by
// workspaceUpdateSchema; arbitrary caller-supplied keys could contain private data.
export const workspaceUpdateMetadata = ({ input }: OsAuditFrame) => ({
	changed: WORKSPACE_UPDATE_FIELDS.filter((field) =>
		Object.hasOwn(fields(input), field),
	),
});

export const archivedPurgeMetadata = ({ output }: OsAuditFrame) => {
	const counts = (kind: string) => {
		const tally = fields(output[kind]);
		return Object.keys(tally).length === 0
			? undefined
			: {
					examined: tally.examined,
					eligible: tally.eligible,
					deleted: tally.deleted,
					skipped: tally.skipped,
					remaining: tally.remaining,
				};
	};
	return {
		dryRun: output.dryRun,
		complete: output.complete,
		stoppedBy: output.stoppedBy,
		workspaces: counts("workspaces"),
		outputs: counts("outputs"),
		conversations: counts("conversations"),
	};
};

export const resourceWorkspaceMetadata = ({ input }: OsAuditFrame) => ({
	workspaceId: input.workspaceId,
});

export const resourceConnectionsMetadata = ({
	input,
	output,
}: OsAuditFrame) => ({
	requestedCount: Array.isArray(input.connections)
		? input.connections.length
		: 0,
	addedCount: Array.isArray(output.added) ? output.added.length : 0,
	failedCount: Array.isArray(output.failed) ? output.failed.length : 0,
});

export const workspaceProjectMetadata = ({ input }: OsAuditFrame) => ({
	workspaceId: input.workspaceId,
	projectId: input.projectId,
});

export const tediScheduleCreateMetadata = ({
	input,
	output,
}: OsAuditFrame) => ({
	scheduleId: optionalString(fields(output.schedule).id),
	name: optionalString(input.name),
	kind: optionalString(input.kind),
	expr: optionalString(input.expr) ?? null,
	everyMs: typeof input.everyMs === "number" ? input.everyMs : null,
	session: optionalString(input.session) ?? null,
	replacedCount: Array.isArray(output.replacedIds)
		? output.replacedIds.length
		: 0,
});

export const tediScheduleUpdateMetadata = ({
	input,
	output,
}: OsAuditFrame) => ({
	scheduleId: optionalString(fields(output.schedule).id),
	changed: [
		"name",
		"kind",
		"expr",
		"tz",
		"everyMs",
		"message",
		"session",
		"expiresAt",
	].filter((key) => input[key] !== undefined),
});

export const scheduleCancellationMetadata = ({ output }: OsAuditFrame) => ({
	removed: output.removed === true,
});

export const factorySkillLinksMetadata = ({ output }: OsAuditFrame) => ({
	dryRun: output.dryRun === true,
	linkedSkillIds: Array.isArray(output.items)
		? output.items
				.map(fields)
				.filter((item) => item.status === "linked")
				.map((item) => optionalString(item.skillId))
				.filter(Boolean)
		: [],
});
