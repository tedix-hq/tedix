import { createTediLogger, contentFreeTediException } from "../../../log";
import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import type { RecordArtifactInput } from "@tedix/api-contract/schemas/cognitive-runtime-artifacts";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { type WorkstationRuntimeBody } from "../../../workstation/computer-body";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreDb } from "@tedix/db/core-store/scope";
import { coreStoreReady } from "../../../core-store";
import { toJsonRecord } from "@tedix/db/utils/json";

import {
	getWorkstationLeaseBundle,
	upsertWorkstationLeaseBundle,
} from "../../../workstation/persistence";
import { uniqueStrings } from "./shared";
import { MAX_REVIEWER_OPENABLE_LOG_BYTES } from "./constants";
import {
	type WorkstationProcessEvidence,
	type WorkstationJobStatus,
} from "./types";
import { buildWorkstationProcessEvidence } from "./process-runtime";
import {
	compactArtifactMetadata,
	resolveWorkstationArtifactScopeRunId,
	sanitizeArtifactIdPart,
	workstationArtifactDescriptor,
	workstationSourceArtifactRefs,
} from "./process-artifact-metadata";
import {
	readBoundedR2Text,
	readPersistedProcessEvidence,
	workstationProcessArtifactRefs,
} from "./process-evidence-storage";

const log = createTediLogger("tedi.workstation.receipt");

export async function recordArtifactRow(
	c: Context<AppEnv>,
	input: RecordArtifactInput,
): Promise<void> {
	const tediConfig = c.get("tediConfig");
	const headers: Record<string, string> = {
		"X-Service-Binding": "true",
		"X-Tedix-Caller": "tedi-workstation-route",
		"X-Tedix-Tedi-Scopes": "tedis:write",
		"X-Tedix-Tedi-Id": tediConfig.id,
	};
	if (tediConfig.organizationId) {
		headers["X-Tedix-Org-Id"] = tediConfig.organizationId;
	}
	if (!c.env.API_SERVICE) throw new Error("api_service_binding_unavailable");
	await callRpc("cognitiveRuntime/recordArtifact", input, {
		apiUrl: "https://api",
		fetch: serviceBindingFetch(c.env.API_SERVICE),
		headers,
	});
}

/** The run and conversation that may own this job's artifact rows, if any. */
function artifactRowOwner(
	c: Context<AppEnv>,
	job: WorkstationJobStatus,
	evidence: WorkstationProcessEvidence,
): { conversationId: string; runId: string } | null {
	const runId = resolveWorkstationArtifactScopeRunId(evidence);
	const conversationId = job.context?.conversationId?.trim();
	return runId &&
		conversationId &&
		job.context?.kernelRunId === runId &&
		evidence.kernelRunId === runId &&
		evidence.conversationId === conversationId &&
		job.context.participantTediId === c.get("tediConfig").id
		? { conversationId, runId }
		: null;
}

function artifactRowId(runId: string, processId: string, idPart: string) {
	return `${runId}:artifact:workstation_process:${sanitizeArtifactIdPart(processId)}:${idPart}`;
}

/**
 * The receipt for a job whose evidence is saved right after the reply. The
 * locators are derived from the job, so they are already the final ones.
 */
export function workstationJobAwaitingEvidence(
	c: Context<AppEnv>,
	job: WorkstationJobStatus,
	body: Record<string, unknown> | null,
): WorkstationJobStatus {
	const r2Refs = c.env.TEDI_STORAGE
		? workstationProcessArtifactRefs(c, job.processId).refs
		: [];
	const planned = buildWorkstationProcessEvidence(c, job, {
		artifactRefs: r2Refs,
		body,
	});
	const owner = c.env.API_SERVICE ? artifactRowOwner(c, job, planned) : null;
	const artifactRefs = [
		...r2Refs,
		...(owner
			? workstationSourceArtifactRefs(r2Refs).map(
					(ref, index) =>
						`artifact://${artifactRowId(owner.runId, job.processId, workstationArtifactDescriptor(ref, index).idPart)}`,
				)
			: []),
	];
	const pending = {
		reason: "saving_after_reply",
		status: "skipped" as const,
	};
	return {
		...job,
		artifactRefs,
		artifactWriteStatus: pending,
		artifactRowPersistence: pending,
		workstationEvidencePersistence: pending,
		evidence: { ...planned, artifactRefs },
	};
}

export async function recordWorkstationProcessArtifactRows(
	c: Context<AppEnv>,
	job: WorkstationJobStatus,
	evidence: WorkstationProcessEvidence,
): Promise<NonNullable<WorkstationJobStatus["artifactRowPersistence"]>> {
	const refs = workstationSourceArtifactRefs(evidence.artifactRefs);
	if (refs.length === 0)
		return { reason: "no_artifact_refs", status: "skipped" };
	const runId = resolveWorkstationArtifactScopeRunId(evidence);
	if (!runId) {
		return {
			reason: "artifact_scope_unavailable",
			status: "skipped",
		};
	}
	if (!c.env.API_SERVICE) {
		return { reason: "api_service_binding_unavailable", status: "skipped" };
	}
	const owner = artifactRowOwner(c, job, evidence);
	if (!owner)
		return { reason: "conversation_provenance_unavailable", status: "skipped" };
	const { conversationId } = owner;

	const tediConfig = c.get("tediConfig");
	const safeProcessId = sanitizeArtifactIdPart(evidence.processId);
	const processArtifacts = workstationProcessArtifactRefs(
		c,
		evidence.processId,
	);
	const keyForRef = new Map([
		[processArtifacts.evidence.ref, processArtifacts.evidence.key],
		[processArtifacts.stdout.ref, processArtifacts.stdout.key],
		[processArtifacts.stderr.ref, processArtifacts.stderr.key],
	]);
	const existingPersistence = job.artifactRowPersistence;
	const trustedExistingIds = new Set(
		existingPersistence &&
			(existingPersistence.status === "persisted" ||
				existingPersistence.status === "failed") &&
			Array.isArray(existingPersistence.artifactIds)
			? existingPersistence.artifactIds
			: [],
	);
	const results = await Promise.all(
		refs.map(async (ref, index) => {
			const descriptor = workstationArtifactDescriptor(ref, index);
			const artifactId = artifactRowId(
				runId,
				evidence.processId,
				descriptor.idPart,
			);
			if (trustedExistingIds.has(artifactId)) return { artifactId };
			const metadata = compactArtifactMetadata({
				subKind: "workstation_process",
				producer: "workstation-adapter",
				source: "workstation_process",
				processId: evidence.processId,
				refType: descriptor.refType,
				eventType: evidence.eventType,
				workItemId: evidence.workItemId,
				kernelRunId: evidence.kernelRunId,
				traceId: evidence.traceId,
				traceBundleId: job.context?.traceBundleId,
				workstationId: evidence.workstationId,
				leaseId: evidence.leaseId,
				sessionId: evidence.sessionId,
				participantId: evidence.participantId,
				participantTediId: evidence.participantTediId,
				profileId: evidence.profileId,
				exitCode: evidence.exitCode,
				canceled: evidence.canceled,
				timedOut: evidence.timedOut,
				ref,
			});
			const inlineContent =
				descriptor.refType === "evidence"
					? `${JSON.stringify({ ...evidence, artifactRefs: refs }, null, 2)}\n`
					: (() => {
							const key = keyForRef.get(ref);
							return key && c.env.TEDI_STORAGE
								? readBoundedR2Text(
										c.env.TEDI_STORAGE,
										key,
										MAX_REVIEWER_OPENABLE_LOG_BYTES,
									)
								: Promise.resolve("");
						})();
			try {
				const content = await inlineContent;
				await recordArtifactRow(c, {
					id: artifactId,
					tediId: tediConfig.id,
					conversationId,
					runId,
					kind: "log",
					name: `workstation_process/${safeProcessId}/${descriptor.name}`,
					mimeType: descriptor.mimeType,
					// Publish the receipt body through the canonical artifact service so
					// an independent reviewer can open artifact://<id>. Keep stdout and
					// stderr as immutable R2-backed rows; the receipt links both logs.
					...(content
						? {
								content,
								contentEncoding: "utf8" as const,
							}
						: { uri: ref }),
					metadata,
				});
				return { artifactId };
			} catch (error) {
				return { error: errorMessage(error) };
			}
		}),
	);
	const artifactIds = results.flatMap((result) =>
		result.artifactId ? [result.artifactId] : [],
	);
	const recorded = artifactIds.length;
	const firstError = results.find((result) => result.error)?.error;
	return {
		artifactIds,
		recorded,
		skipped: refs.length - recorded,
		status: firstError ? "failed" : "persisted",
		...(firstError ? { error: firstError } : {}),
	};
}

export async function addWorkItemProcessComment(
	c: Context<AppEnv>,
	evidence: WorkstationProcessEvidence,
	outputPreview: { stdoutTail: string; stderrTail: string } | null,
): Promise<void> {
	const workItemId = evidence.workItemId?.trim();
	if (
		!workItemId ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			workItemId,
		)
	)
		return;
	if (!evidence.terminal && !evidence.canceled && !evidence.timedOut) return;
	if (!c.env.API_SERVICE) return;

	const tediConfig = c.get("tediConfig");
	const eventLabel = evidence.canceled
		? "canceled"
		: evidence.timedOut
			? "timed_out"
			: evidence.exitCode === 0
				? "completed"
				: "failed";

	const artifactCount = evidence.artifactRefs.length;
	const lines: string[] = [
		`Command: ${(evidence.command ?? "").slice(0, 200)}`,
		`Exit code: ${evidence.exitCode ?? "—"} (${eventLabel})`,
	];
	if (evidence.startedAt && evidence.endedAt) {
		const ms =
			new Date(evidence.endedAt).getTime() -
			new Date(evidence.startedAt).getTime();
		lines.push(`Duration: ${ms}ms`);
	}

	const stdoutPreview = outputPreview?.stdoutTail?.slice(-800) ?? "";
	const stderrPreview = outputPreview?.stderrTail?.slice(-400) ?? "";
	if (stdoutPreview) {
		lines.push(`\nstdout (tail):\n${stdoutPreview}`);
	}
	if (stderrPreview) {
		lines.push(`\nstderr (tail):\n${stderrPreview}`);
	}

	lines.push(`\nArtifacts: ${artifactCount}`);
	for (const ref of evidence.artifactRefs.slice(0, 3)) {
		lines.push(`  ${ref.slice(0, 300)}`);
	}
	if (artifactCount > 3)
		lines.push(`  (${artifactCount - 3} more refs in metadata.artifactRefs)`);

	const commentBody = lines.join("\n").slice(0, 5000);
	const metadata: Record<string, unknown> = {
		processId: evidence.processId,
		eventType: evidence.eventType,
		exitCode: evidence.exitCode,
		artifactCount,
		kernelRunId: evidence.kernelRunId,
		leaseId: evidence.leaseId,
		participantId: evidence.participantId,
		participantTediId: evidence.participantTediId,
		sessionId: evidence.sessionId,
		workstationId: evidence.workstationId,
	};
	if (artifactCount > 0)
		metadata.artifactRefs = evidence.artifactRefs.slice(0, 5);

	const headers: Record<string, string> = {
		"X-Service-Binding": "true",
		"X-Tedix-Caller": "tedi-workstation-route",
		"X-Tedix-Tedi-Id": tediConfig.id,
	};
	if (tediConfig.organizationId)
		headers["X-Tedix-Org-Id"] = tediConfig.organizationId;

	try {
		await callRpc(
			"workItems/addComment",
			{
				id: workItemId,
				authorType: "tedi",
				authorId: tediConfig.id,
				body: commentBody,
				eventType: `workstation.process.${eventLabel}`,
				metadata,
			},
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(c.env.API_SERVICE),
				headers,
			},
		);
	} catch (error) {
		console.warn(
			"[workstation] addWorkItemProcessComment error:",
			error instanceof Error ? error.message : String(error),
		);
	}
}

export async function stageWorkstationSpool(
	body: WorkstationRuntimeBody,
	bucket: R2Bucket,
	path: string,
	key: string,
): Promise<void> {
	const file = await body.readFile(path, { encoding: "none" });
	const bytes =
		file.content instanceof Uint8Array
			? file.content
			: new TextEncoder().encode(file.content);
	await bucket.put(key, bytes, {
		httpMetadata: { contentType: "text/plain; charset=utf-8" },
	});
}

export async function writeWorkstationProcessArtifacts(
	c: Context<AppEnv>,
	job: WorkstationJobStatus,
	body: Record<string, unknown> | null,
): Promise<{
	artifactRefs: string[];
	evidence: WorkstationProcessEvidence;
	status: WorkstationJobStatus["artifactWriteStatus"];
}> {
	if (!job.terminal) {
		const evidence = buildWorkstationProcessEvidence(c, job, { body });
		return {
			artifactRefs: [],
			evidence,
			status: { reason: "process_not_terminal", status: "skipped" },
		};
	}
	if (!c.env.TEDI_STORAGE || typeof c.env.TEDI_STORAGE.put !== "function") {
		const evidence = buildWorkstationProcessEvidence(c, job, { body });
		return {
			artifactRefs: [],
			evidence,
			status: { reason: "storage_binding_unavailable", status: "skipped" },
		};
	}

	const artifacts = workstationProcessArtifactRefs(c, job.processId);
	const evidence = buildWorkstationProcessEvidence(c, job, {
		artifactRefs: artifacts.refs,
		body,
	});
	try {
		const uploads = await Promise.allSettled([
			stageWorkstationSpool(
				c.get("sandbox"),
				c.env.TEDI_STORAGE,
				job.stdoutPath,
				artifacts.stdout.key,
			),
			stageWorkstationSpool(
				c.get("sandbox"),
				c.env.TEDI_STORAGE,
				job.stderrPath,
				artifacts.stderr.key,
			),
		]);
		const failed = uploads.find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
		await c.env.TEDI_STORAGE.put(
			artifacts.evidence.key,
			`${JSON.stringify(evidence, null, 2)}\n`,
			{ httpMetadata: { contentType: "application/json" } },
		);
		return {
			artifactRefs: artifacts.refs,
			evidence,
			status: { status: "persisted" },
		};
	} catch (error) {
		const status = { error: errorMessage(error), status: "failed" as const };
		const partial = {
			...buildWorkstationProcessEvidence(c, job, { body }),
			artifactWriteStatus: status,
		};
		try {
			// Terminal truth survives failed log transport. Create-only prevents a
			// delayed failed upload from replacing a concurrent complete receipt.
			const written = await c.env.TEDI_STORAGE.put(
				artifacts.evidence.key,
				JSON.stringify(partial),
				{
					httpMetadata: { contentType: "application/json" },
					onlyIf: { etagDoesNotMatch: "*" },
				},
			);
			if (!written) {
				const retained = await readPersistedProcessEvidence(c, job.processId);
				if (retained)
					return {
						artifactRefs: retained.artifactRefs,
						evidence: retained,
						status: retained.artifactWriteStatus ?? { status: "persisted" },
					};
			}
		} catch (retentionError) {
			log.error("Terminal receipt retention failed", {
				event: "workstation.receipt_retention_failed",
				leaseId: c.get("workstationRuntimeSelection")?.leaseId ?? undefined,
				outcome: "unavailable",
				error: contentFreeTediException(retentionError),
			});
		}
		return { artifactRefs: [], evidence: partial, status };
	}
}

export function workstationProcessEvidenceMetadata(
	metadata: Record<string, JsonValue>,
	evidence: WorkstationProcessEvidence,
): Record<string, JsonValue> {
	return toJsonRecord({
		...metadata,
		lastWorkstationProcessEvidence: evidence,
		// Keep the hot lease receipt bounded. Full job history is represented by
		// immutable artifact refs and process evidence rows, not an ever-growing
		// JSON object rewritten on every poll.
		workstationProcessEvidence: {
			[evidence.processId]: evidence,
		},
	});
}

export async function persistWorkstationProcessEvidence(
	c: Context<AppEnv>,
	evidence: WorkstationProcessEvidence,
): Promise<
	NonNullable<WorkstationJobStatus["workstationEvidencePersistence"]>
> {
	if (evidence.artifactRefs.length === 0) {
		return { reason: "no_artifact_refs", status: "skipped" };
	}
	if (!coreStoreReady(c.env))
		return { reason: "db_binding_unavailable", status: "skipped" };
	try {
		const db = coreDb(c.env);
		const bundle = await getWorkstationLeaseBundle(db, evidence.leaseId);
		if (!bundle) return { reason: "lease_not_found", status: "skipped" };
		const refs = evidence.artifactRefs;
		const existingSession = bundle.workstationLease.sessions.find(
			(session) => session.id === evidence.sessionId,
		);
		const terminalSession = existingSession
			? {
					...existingSession,
					artifactRefs: uniqueStrings([
						...existingSession.artifactRefs,
						...refs,
					]),
					endedAt: evidence.endedAt ?? new Date().toISOString(),
					metadata: workstationProcessEvidenceMetadata(
						existingSession.metadata,
						evidence,
					),
					status:
						evidence.canceled || evidence.timedOut
							? ("archived" as const)
							: evidence.exitCode === 0
								? ("ready" as const)
								: ("degraded" as const),
				}
			: null;
		const updated = {
			workstation: {
				...bundle.workstation,
				artifactRefs: uniqueStrings([
					...bundle.workstation.artifactRefs,
					...refs,
				]),
				metadata: workstationProcessEvidenceMetadata(
					bundle.workstation.metadata,
					evidence,
				),
			},
			workstationLease: {
				...bundle.workstationLease,
				artifactRefs: uniqueStrings([
					...bundle.workstationLease.artifactRefs,
					...refs,
				]),
				metadata: workstationProcessEvidenceMetadata(
					bundle.workstationLease.metadata,
					evidence,
				),
				// Persist only the session finalized by this job. Replaying the
				// complete lease history made job reads slower after every run.
				sessions: terminalSession ? [terminalSession] : [],
				updatedAt: new Date().toISOString(),
			},
		};
		await upsertWorkstationLeaseBundle(db, updated);
		return { status: "persisted" };
	} catch (error) {
		return { error: errorMessage(error), status: "failed" };
	}
}

export async function promoteWorkstationJobEvidence(
	c: Context<AppEnv>,
	job: WorkstationJobStatus,
	body: Record<string, unknown> | null,
	/** Another write to the same lease row that must land first. */
	leaseWritten?: Promise<unknown>,
): Promise<WorkstationJobStatus> {
	const artifactResult = await writeWorkstationProcessArtifacts(c, job, body);
	const artifactRowPersistence = await recordWorkstationProcessArtifactRows(
		c,
		job,
		artifactResult.evidence,
	);
	const evidence = {
		...artifactResult.evidence,
		artifactRefs: uniqueStrings([
			...artifactResult.evidence.artifactRefs,
			...(artifactRowPersistence.artifactIds ?? []).map(
				(artifactId) => `artifact://${artifactId}`,
			),
		]),
	};
	if (
		evidence.artifactRefs.length !==
			artifactResult.evidence.artifactRefs.length &&
		c.env.TEDI_STORAGE
	) {
		const artifacts = workstationProcessArtifactRefs(c, job.processId);
		try {
			await c.env.TEDI_STORAGE.put(
				artifacts.evidence.key,
				`${JSON.stringify(evidence, null, 2)}\n`,
				{ httpMetadata: { contentType: "application/json" } },
			);
		} catch (error) {
			console.warn(
				"[workstation] openable artifact refs could not be added to the persisted receipt:",
				errorMessage(error),
			);
		}
	}
	await leaseWritten;
	const persistence = await persistWorkstationProcessEvidence(c, evidence);
	await addWorkItemProcessComment(c, evidence, {
		stdoutTail: job.stdoutTail,
		stderrTail: job.stderrTail,
	});
	return {
		...job,
		artifactRefs: evidence.artifactRefs,
		artifactWriteStatus: artifactResult.status,
		artifactRowPersistence,
		evidence,
		workstationEvidencePersistence: persistence,
	};
}
