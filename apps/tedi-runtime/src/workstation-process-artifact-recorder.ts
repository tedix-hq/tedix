import {
	compactArtifactMetadata,
	sanitizeArtifactIdPart,
	workstationArtifactDescriptor,
} from "@tedix/worker-kit/workstation-artifact-names";
import type { HttpPlatformClient } from "./brain/platform-client";
import { logTediPersistenceFailure } from "./persistence-failure-log";

export interface WorkstationProcessArtifactRegistrationInput {
	platform: HttpPlatformClient;
	tediId: string;
	conversationId: string;
	runId: string;
	processId: string;
	artifactRefs: string[];
	/** Canonical ids already persisted by the trusted workstation edge. */
	persistedArtifactIds?: string[];
	evidence?: Record<string, unknown>;
	traceBundleId?: string;
}

export interface WorkstationProcessArtifactRegistrationResult {
	ok: boolean;
	artifactIds: string[];
	recorded: number;
	skipped: number;
	error?: string;
}

function optionalIdentity(
	value: string | null | undefined,
): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

export function resolveWorkstationProcessArtifactRunId(input: {
	activeRunId?: string | null;
	evidenceKernelRunId?: string | null;
	evidenceWorkItemId?: string | null;
	inputKernelRunId?: string | null;
	inputWorkItemId?: string | null;
}): string | undefined {
	const inputWorkItemId = optionalIdentity(input.inputWorkItemId);
	const evidenceWorkItemId = optionalIdentity(input.evidenceWorkItemId);
	return (
		optionalIdentity(input.inputKernelRunId) ??
		(inputWorkItemId ? `work-item:${inputWorkItemId}` : undefined) ??
		optionalIdentity(input.evidenceKernelRunId) ??
		(evidenceWorkItemId ? `work-item:${evidenceWorkItemId}` : undefined) ??
		optionalIdentity(input.activeRunId)
	);
}

export function trustedPersistedWorkstationArtifactIds(input: {
	persistedEvidenceReadback: unknown;
	persistence: Record<string, unknown> | undefined;
	artifactRefs: readonly string[];
	runId: string;
	processId: string;
}): string[] {
	if (
		input.persistedEvidenceReadback !== true ||
		input.persistence?.status !== "skipped" ||
		input.persistence.reason !== "evidence_already_persisted"
	) {
		return [];
	}
	const aliases = new Set(
		input.artifactRefs
			.map((ref) => ref.trim())
			.filter((ref) => ref.startsWith("artifact://"))
			.map((ref) => ref.slice("artifact://".length)),
	);
	const safeProcessId = sanitizeArtifactIdPart(input.processId);
	return Array.from(
		new Set(
			input.artifactRefs
				.map((ref) => ref.trim())
				.filter((ref) => ref.startsWith("r2://"))
				.map((ref, index) => {
					const descriptor = workstationArtifactDescriptor(ref, index);
					return `${input.runId}:artifact:workstation_process:${safeProcessId}:${descriptor.idPart}`;
				})
				.filter((id) => aliases.has(id)),
		),
	);
}

export function trustedExistingWorkstationArtifactIds(input: {
	persistence: Record<string, unknown> | undefined;
	artifactRefs: readonly string[];
	runId: string;
	processId: string;
}): string[] {
	if (
		input.persistence?.status !== "persisted" &&
		input.persistence?.status !== "failed"
	) {
		return [];
	}
	const claimed = new Set(
		Array.isArray(input.persistence.artifactIds)
			? input.persistence.artifactIds.filter(
					(id): id is string => typeof id === "string",
				)
			: [],
	);
	const safeProcessId = sanitizeArtifactIdPart(input.processId);
	return Array.from(
		new Set(
			input.artifactRefs
				.map((ref) => ref.trim())
				.filter((ref) => ref.startsWith("r2://"))
				.map((ref, index) => {
					const descriptor = workstationArtifactDescriptor(ref, index);
					return `${input.runId}:artifact:workstation_process:${safeProcessId}:${descriptor.idPart}`;
				})
				.filter((id) => claimed.has(id)),
		),
	);
}

/**
 * Register terminal workstation process R2 refs as canonical TediArtifact rows.
 *
 * The Tedi edge already writes `evidence.json`, `stdout.log`, and `stderr.log`
 * to R2. This helper deliberately does not rewrite those objects; it only
 * creates deterministic artifact rows for the active child run so
 * `kernelRuntime.readChildRunEvidence` can return process logs through the
 * normal `evidence.artifacts` contract.
 */
export async function recordWorkstationProcessArtifactRefs(
	opts: WorkstationProcessArtifactRegistrationInput,
): Promise<WorkstationProcessArtifactRegistrationResult> {
	const refs = Array.from(
		new Set(
			opts.artifactRefs
				.map((ref) => ref.trim())
				.filter((ref) => ref.startsWith("r2://")),
		),
	);
	if (
		!opts.conversationId.trim() ||
		!opts.runId.trim() ||
		!opts.processId.trim() ||
		refs.length === 0
	) {
		return {
			ok: true,
			artifactIds: [],
			recorded: 0,
			skipped: refs.length,
		};
	}

	const trustedPersistedIds = new Set(
		(opts.persistedArtifactIds ?? []).map((id) => id.trim()).filter(Boolean),
	);
	let recorded = 0;
	let failed = false;
	const saved = await Promise.all(
		refs.map(async (ref, index) => {
			const descriptor = workstationArtifactDescriptor(ref, index);
			const safeProcessId = sanitizeArtifactIdPart(opts.processId);
			const artifactId = `${opts.runId}:artifact:workstation_process:${safeProcessId}:${descriptor.idPart}`;
			if (trustedPersistedIds.has(artifactId)) {
				return artifactId;
			}
			const metadata = compactArtifactMetadata({
				subKind: "workstation_process",
				producer: "workstation-adapter",
				source: "workstation_process",
				processId: opts.processId,
				refType: descriptor.refType,
				eventType: opts.evidence?.eventType,
				workItemId: opts.evidence?.workItemId,
				kernelRunId: opts.evidence?.kernelRunId,
				traceId: opts.evidence?.traceId,
				traceBundleId: opts.traceBundleId,
				workstationId: opts.evidence?.workstationId,
				leaseId: opts.evidence?.leaseId,
				sessionId: opts.evidence?.sessionId,
				profileId: opts.evidence?.profileId,
				exitCode: opts.evidence?.exitCode,
				canceled: opts.evidence?.canceled,
				timedOut: opts.evidence?.timedOut,
				ref,
			});
			try {
				await opts.platform.recordArtifact({
					id: artifactId,
					tediId: opts.tediId,
					conversationId: opts.conversationId,
					runId: opts.runId,
					kind: "log",
					name: `workstation_process/${safeProcessId}/${descriptor.name}`,
					mimeType: descriptor.mimeType,
					uri: ref,
					accessClassification: "runtime_private",
					metadata,
				});
				recorded += 1;
				return artifactId;
			} catch (err) {
				failed = true;
				logTediPersistenceFailure(
					"tedi.artifact.workstation_record_failed",
					err,
				);
				return null;
			}
		}),
	);
	const artifactIds = saved.filter((id) => id !== null);

	return {
		ok: !failed,
		artifactIds,
		recorded,
		skipped: refs.length - recorded,
		...(failed ? { error: "workstation_artifact_record_failed" } : {}),
	};
}
