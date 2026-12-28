import type { Context } from "hono";
import type { AppEnv, TediConfig } from "../../../types";
import {
	WorkstationSessionKindSchema,
	type WorkstationSessionKind,
	type WorkstationSeatRole,
	type WorkstationOperationLock,
} from "@tedix/api-contract/schemas/workstation";
import {
	type WorkstationExecResult,
	type WorkstationLaunchResult,
	type WorkstationExecutionStatus,
	withWorkstationObservationDeadline,
	workstationExecutionStatus,
} from "../../../workstation/computer-body";
import {
	commandMayPush,
	pushPublicationProof,
} from "../../../workstation/push-publication";
import { getWorkstationLeaseBundle } from "../../../workstation/persistence";

import { canAccessInactiveWorkstation } from "../../../workstation/inactive-lease-access";
import {
	type WorkstationSessionSelection,
	type WorkstationOperationLockSelection,
	type WorkstationExecOptions,
	type ToolProbe,
	type WorkstationRequestPhases,
	type WorkstationJobStatus,
	type WorkstationProcessEventType,
	type WorkstationOperationLockSource,
	type WorkstationProcessEvidence,
} from "./types";
import {
	stringBodyValue,
	jobPaths,
	clampPositive,
	activeWorkstationIdentity,
	traceIdFromRequest,
} from "./shared";
import {
	ACTIVE_WORKSTATION_PROFILE_ID,
	DEFAULT_PROCESS_TAIL_BYTES,
	MAX_PROCESS_TAIL_BYTES,
} from "./constants";
import { workstationRequestPhases } from "./timings";
import { coreDb } from "@tedix/db/core-store/scope";
import { coreStoreReady } from "../../../core-store";
import { parseWorkstationProcessContext } from "./process-context";
import { refusedPushReceipts } from "./refused-push";

export async function parseJsonBody(c: Context<AppEnv>) {
	try {
		return (await c.req.json()) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export type JobObservationDiagnostics = {
	retainedEvidence: string;
	nativeRegistry: string;
};

export async function readJobStatus(
	c: Context<AppEnv>,
	processId: string,
	options: {
		tailBytes?: unknown;
		phases?: WorkstationRequestPhases;
		diagnostics?: JobObservationDiagnostics;
	} = {},
): Promise<WorkstationJobStatus> {
	const phases = options.phases ?? workstationRequestPhases();
	let association: WorkstationLaunchResult | null = null;
	let observed: WorkstationExecutionStatus | null = null;
	let unavailable = false;
	try {
		association = await phases.time("association", () =>
			withWorkstationObservationDeadline(
				() => c.get("sandbox").readExecutionAssociation(processId),
				{ timeoutMs: 10000, operation: "process association" },
			),
		);
		if (association)
			observed = await phases.time("nativeStatus", () =>
				withWorkstationObservationDeadline(
					() =>
						workstationExecutionStatus(c.get("sandbox"), processId, {
							includeLogs: false,
						}),
					{ timeoutMs: 10000, operation: "process status" },
				),
			);
	} catch {
		unavailable = true;
	}
	const metadata = association?.metadata;
	const tailBytes = clampPositive(
		options.tailBytes,
		DEFAULT_PROCESS_TAIL_BYTES,
		MAX_PROCESS_TAIL_BYTES,
	);
	const paths = jobPaths(processId);
	const empty = { text: "", bytes: 0, truncated: false };
	const sandbox = c.get("sandbox");
	const logs = observed?.found
		? await phases.time("logTails", () =>
				Promise.all([
					sandbox.readFileTail(paths.stdoutPath, tailBytes).catch(() => ({
						...empty,
						truncated: true,
					})),
					sandbox.readFileTail(paths.stderrPath, tailBytes).catch(() => ({
						...empty,
						truncated: true,
					})),
				]),
			)
		: [empty, empty];
	const stdout = logs[0]!,
		stderr = logs[1]!;
	const context = metadata
		? parseWorkstationProcessContext(JSON.stringify(metadata.context))
		: null;
	const refusedPushes = observed?.terminal
		? await phases.time("refusedPushes", async () =>
				refusedPushReceipts(c, {
					// The refusal is at the end of the log, whatever tail was asked for.
					stdout:
						stdout.truncated && tailBytes < DEFAULT_PROCESS_TAIL_BYTES
							? (
									await sandbox
										.readFileTail(paths.stdoutPath, DEFAULT_PROCESS_TAIL_BYTES)
										.catch(() => stdout)
								).text
							: stdout.text,
					workItemId: context?.workItemId,
					workAttemptId: context?.workAttemptId,
					computerOpen: true,
				}),
			)
		: [];
	if (options.diagnostics)
		options.diagnostics.nativeRegistry = observed?.observation ?? "not_found";
	return {
		id: processId,
		processId,
		found: !!association,
		...(unavailable ||
		(association &&
			(!observed ||
				observed.observation === "unavailable" ||
				observed.observation === "not_found"))
			? { observation: "unavailable" as const }
			: {}),
		command: metadata?.command ?? null,
		cwd: metadata?.cwd ?? null,
		context,
		process: null,
		running: observed?.running ?? false,
		terminal: observed?.terminal ?? false,
		exitCode: observed?.exitCode ?? null,
		signal: observed?.signal,
		canceled: false,
		canceledAt: null,
		timeoutMs: metadata?.timeoutMs ?? null,
		timedOut: observed?.timedOut ?? false,
		timedOutAt: observed?.timedOut ? (observed.endedAt ?? null) : null,
		startedAt: observed?.startedAt ?? null,
		endedAt: observed?.endedAt ?? null,
		logDir: paths.logDir,
		stdoutPath: paths.stdoutPath,
		stderrPath: paths.stderrPath,
		tailBytes,
		stdoutBytes: stdout.bytes,
		stderrBytes: stderr.bytes,
		stdoutTruncated: stdout.truncated,
		stderrTruncated: stderr.truncated,
		stdoutTail: stdout.text,
		stderrTail: stderr.text,
		...(observed?.terminal && commandMayPush(metadata?.command ?? "")
			? { publicationProof: pushPublicationProof(stdout.text) }
			: {}),
		...(refusedPushes.length ? { refusedPushes } : {}),
	};
}

export function parseWorkstationSessionKind(
	value: unknown,
	fallback: WorkstationSessionKind,
): WorkstationSessionKind | null {
	if (value === undefined || value === null || value === "") return fallback;
	const parsed = WorkstationSessionKindSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

export function workstationSessionSelection(
	tediConfig: TediConfig,
	body: Record<string, unknown> | null,
	fallbackKind: WorkstationSessionKind,
):
	| { ok: true; session: WorkstationSessionSelection }
	| { ok: false; error: string } {
	const identity = activeWorkstationIdentity(tediConfig);
	const sessionKind = parseWorkstationSessionKind(
		body?.sessionKind,
		fallbackKind,
	);
	if (!sessionKind) {
		return {
			ok: false,
			error: `sessionKind must be one of: ${WorkstationSessionKindSchema.options.join(", ")}`,
		};
	}
	const sessionId =
		stringBodyValue(body, "sessionId") ??
		(sessionKind === "shell"
			? identity.sessionId
			: `${identity.workstationId}_${sessionKind}`);
	const participantId =
		stringBodyValue(body, "participantId") ?? identity.leadParticipantId;
	const participantRole =
		participantId === identity.leadParticipantId ? "lead" : "collaborator";
	return {
		ok: true,
		session: {
			leadParticipantId: identity.leadParticipantId,
			leaseId: identity.leaseId,
			participantId,
			participantRole,
			participantTediId: tediConfig.id,
			sessionId,
			sessionKind,
			workstationId: identity.workstationId,
		},
	};
}

export const ACTIVE_WORKSTATION_PARTICIPANT_STATUSES = new Set([
	"active",
	"invited",
	"paused",
]);

export async function workstationSessionSelectionForRequest(
	c: Context<AppEnv>,
	body: Record<string, unknown> | null,
	fallbackKind: WorkstationSessionKind,
): Promise<
	| { ok: true; session: WorkstationSessionSelection }
	| { ok: false; error: string; status?: number }
> {
	const tediConfig = c.get("tediConfig");
	const base = workstationSessionSelection(tediConfig, body, fallbackKind);
	if (!base.ok) return base;

	const requestedLeaseId = stringBodyValue(body, "leaseId");
	// An EXPLICIT lease selection always resolves the durable D1 bundle, even
	// when its id equals the deterministic implicit id. Treating that equality as
	// an implicit selection rebuilt a blank envelope and erased the lease's Work
	// Item/run/trace correlation on every reuse.
	if (!requestedLeaseId) return base;
	if (!coreStoreReady(c.env)) {
		return {
			ok: false,
			error: "workstation lease selection requires DB persistence",
			status: 503,
		};
	}

	const bundle = await getWorkstationLeaseBundle(
		coreDb(c.env),
		requestedLeaseId,
	);
	if (!bundle) {
		return {
			ok: false,
			error: `workstation lease not found: ${requestedLeaseId}`,
			status: 404,
		};
	}
	const lease = bundle.workstationLease;
	if (lease.organizationId !== tediConfig.organizationId) {
		return {
			ok: false,
			error: `workstation lease ${requestedLeaseId} is not in this organization`,
			status: 403,
		};
	}
	if (lease.profileId !== ACTIVE_WORKSTATION_PROFILE_ID) {
		return {
			ok: false,
			error: `workstation lease ${requestedLeaseId} is not a workstation`,
			status: 400,
		};
	}

	const explicitParticipantId = stringBodyValue(body, "participantId");
	const leadParticipant =
		lease.participants.find((participant) => participant.role === "lead") ??
		lease.participants[0] ??
		null;
	const participant =
		(explicitParticipantId
			? lease.participants.find(
					(candidate) => candidate.id === explicitParticipantId,
				)
			: lease.participants.find(
					(candidate) => candidate.tediId === tediConfig.id,
				)) ?? null;
	if (!participant) {
		return {
			ok: false,
			error: `workstation lease ${requestedLeaseId} has no selectable participant`,
			status: 403,
		};
	}
	if (
		!ACTIVE_WORKSTATION_PARTICIPANT_STATUSES.has(participant.status) &&
		!canAccessInactiveWorkstation({
			path: new URL(c.req.url).pathname,
			leaseStatus: lease.status,
			participantRole: participant.role,
			participantStatus: participant.status,
			preserveChanges: body?.preserveChanges === true,
		})
	) {
		return {
			ok: false,
			error: `workstation participant ${participant.id} is not active`,
			status: 403,
		};
	}
	if (explicitParticipantId && participant.leaseId !== requestedLeaseId) {
		return {
			ok: false,
			error: `workstation participant ${explicitParticipantId} does not belong to lease ${requestedLeaseId}`,
			status: 403,
		};
	}
	if (explicitParticipantId && participant.tediId !== tediConfig.id) {
		return {
			ok: false,
			error: `workstation participant ${explicitParticipantId} does not belong to tedi ${tediConfig.id}`,
			status: 403,
		};
	}
	const requestedWorkstationId = stringBodyValue(body, "workstationId");
	if (
		requestedWorkstationId &&
		requestedWorkstationId !== bundle.workstation.id
	) {
		return {
			ok: false,
			error: `workstationId ${requestedWorkstationId} does not match lease ${requestedLeaseId}`,
			status: 403,
		};
	}

	const sessionKind = base.session.sessionKind;
	const sessionId =
		stringBodyValue(body, "sessionId") ??
		(sessionKind === "shell"
			? `${bundle.workstation.id}_shell`
			: `${bundle.workstation.id}_${sessionKind}`);
	const existingSession =
		lease.sessions.find((session) => session.id === sessionId) ?? null;
	if (
		existingSession?.participantId &&
		existingSession.participantId !== participant.id
	) {
		return {
			ok: false,
			error: `workstation session ${sessionId} belongs to participant ${existingSession.participantId}`,
			status: 403,
		};
	}

	return {
		ok: true,
		session: {
			leaseBundle: bundle,
			leadParticipantId: leadParticipant?.id ?? participant.id,
			leaseId: lease.id,
			participantId: participant.id,
			participantRole: participant.role,
			participantTediId: participant.tediId,
			sessionId,
			sessionKind,
			workstationId: bundle.workstation.id,
		},
	};
}

export function processEventType(
	job: WorkstationJobStatus,
): WorkstationProcessEventType {
	if (job.canceled) return "workstation.process.canceled";
	if (job.timedOut) return "workstation.process.timed_out";
	if (!job.terminal) return "workstation.process.started";
	if (job.exitCode === 0) return "workstation.process.completed";
	return "workstation.process.failed";
}

export const WORKSTATION_NON_IDEMPOTENT_AUTHORITY_ROLES =
	new Set<WorkstationSeatRole>(["lead", "operator", "specialist"]);

export function workstationApprovalEscalation(input: {
	approvalKind: "workstation.operation" | "workstation.process.cancel";
	operationLock?: WorkstationOperationLock | null;
	operationLockSource?: WorkstationOperationLockSource | null;
	ownerParticipantId?: string | null;
	reason: string;
	requestingParticipantId?: string | null;
	requestingParticipantRole?: WorkstationSeatRole | null;
	requiredRoles: WorkstationSeatRole[];
}) {
	return {
		approvalKind: input.approvalKind,
		approvalRequired: true,
		operationLock: input.operationLock ?? null,
		operationLockSource: input.operationLockSource ?? null,
		ownerParticipantId: input.ownerParticipantId ?? null,
		reason: input.reason,
		requestingParticipantId: input.requestingParticipantId ?? null,
		requestingParticipantRole: input.requestingParticipantRole ?? null,
		requiredRoles: input.requiredRoles,
	};
}

export function workstationOperationAuthority(
	session: WorkstationSessionSelection,
	lock: WorkstationOperationLockSelection | null,
):
	| { ok: true }
	| {
			ok: false;
			error: string;
			escalation: ReturnType<typeof workstationApprovalEscalation>;
	  } {
	if (!lock) return { ok: true };
	if (WORKSTATION_NON_IDEMPOTENT_AUTHORITY_ROLES.has(session.participantRole)) {
		return { ok: true };
	}
	const requiredRoles = Array.from(WORKSTATION_NON_IDEMPOTENT_AUTHORITY_ROLES);
	const escalation = workstationApprovalEscalation({
		approvalKind: "workstation.operation",
		operationLock: lock.kind,
		operationLockSource: lock.source,
		reason: "participant_role_requires_approval",
		requestingParticipantId: session.participantId,
		requestingParticipantRole: session.participantRole,
		requiredRoles,
	});
	return {
		ok: false,
		error: `participant ${session.participantId} with role ${session.participantRole} requires approval for workstation operation ${lock.kind}`,
		escalation,
	};
}

export function buildWorkstationProcessEvidence(
	c: Context<AppEnv>,
	job: WorkstationJobStatus,
	input: {
		artifactRefs?: string[];
		body?: Record<string, unknown> | null;
		cwd?: string | null;
		eventType?: WorkstationProcessEventType;
	} = {},
): WorkstationProcessEvidence {
	const tediConfig = c.get("tediConfig");
	const selection = workstationSessionSelection(
		tediConfig,
		input.body ?? null,
		job.context?.sessionKind ?? "shell",
	);
	let ids: WorkstationSessionSelection;
	if (selection.ok) {
		ids = selection.session;
	} else {
		const fallbackIdentity = activeWorkstationIdentity(tediConfig);
		ids = {
			leadParticipantId: fallbackIdentity.leadParticipantId,
			leaseId: fallbackIdentity.leaseId,
			participantId: fallbackIdentity.leadParticipantId,
			participantRole: "lead",
			participantTediId: tediConfig.id,
			sessionId: fallbackIdentity.sessionId,
			sessionKind: "shell",
			workstationId: fallbackIdentity.workstationId,
		};
	}
	return {
		conversationId: job.context?.conversationId ?? null,
		eventType: input.eventType ?? processEventType(job),
		workstationId: job.context?.workstationId ?? ids.workstationId,
		leaseId: job.context?.leaseId ?? ids.leaseId,
		profileId: ACTIVE_WORKSTATION_PROFILE_ID,
		sessionId: job.context?.sessionId ?? ids.sessionId,
		sessionKind: job.context?.sessionKind ?? ids.sessionKind,
		processId: job.processId,
		participantId: job.context?.participantId ?? ids.participantId,
		participantTediId: job.context?.participantTediId ?? ids.participantTediId,
		workItemId:
			job.context?.workItemId ??
			stringBodyValue(input.body ?? null, "workItemId") ??
			null,
		kernelRunId:
			job.context?.kernelRunId ??
			stringBodyValue(input.body ?? null, "kernelRunId") ??
			null,
		traceId:
			job.context?.traceId ??
			stringBodyValue(input.body ?? null, "traceId") ??
			traceIdFromRequest(c) ??
			null,
		operationLock: job.context?.operationLock ?? null,
		operationLockSource: job.context?.operationLockSource ?? null,
		command: job.command,
		cwd: input.cwd ?? job.cwd,
		startedAt: job.startedAt,
		endedAt: job.endedAt,
		terminal: job.terminal,
		running: job.running,
		exitCode: job.exitCode,
		...(job.signal === undefined ? {} : { signal: job.signal }),
		canceled: job.canceled,
		canceledAt: job.canceledAt,
		timeoutMs: job.timeoutMs,
		timedOut: job.timedOut,
		timedOutAt: job.timedOutAt,
		localLogPaths: {
			logDir: job.logDir,
			stdoutPath: job.stdoutPath,
			stderrPath: job.stderrPath,
		},
		artifactRefs: input.artifactRefs ?? [],
	};
}
