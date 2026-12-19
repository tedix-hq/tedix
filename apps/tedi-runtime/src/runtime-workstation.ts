import { withCompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import {
	recordWorkstationProcessArtifactRefs,
	resolveWorkstationProcessArtifactRunId,
	trustedExistingWorkstationArtifactIds,
	trustedPersistedWorkstationArtifactIds,
} from "./workstation-process-artifact-recorder";
import type { HttpPlatformClient } from "./brain/platform-client";
import { type ComputerWorkspaceScope } from "./computer-workspace-scope";
import {
	computerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
} from "./computer-workspace-scope";
import {
	buildRepoCommitGateCommand,
	classifyRepoCommitGateResult,
} from "./repo-commit-gate";
import type { RepoCommitGateVerdict } from "./repo-commit-gate";
import {
	repoSnapshotManifest,
	repoSnapshotCommand,
	readRepoSnapshotResult,
	type RepoSnapshotInput,
} from "./repo-commit-snapshot";
import { identityValue, unknownRecord } from "./facet-turn-context";
import type { ActiveTurnBinding } from "./runtime-state";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import {
	cancelWorkstationProcess,
	readWorkstationProcess,
	startWorkstationProcess,
	waitWorkstationProcess,
} from "./workstation-execution-tools";
import type {
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
} from "./workstation-inputs";
import {
	compactPublicWorkstationJobReadReceipt,
	sanitizePublicWorkstationJobReceipt,
} from "./workstation-job-receipt";
import {
	resolveWorkstationTurnIdentity,
	withWorkstationTurnContext,
	workstationProcessConversationProvenance,
	type WorkstationTurnContext,
} from "./workstation-turn-context";

function stringArrayFromUnknown(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

export const runtimeWorkstation = {
	async runRepoCommitGate(
		this: RuntimeWorkstationHost,
		input: RepoSnapshotInput,
		turnContext: WorkstationTurnContext | null,
	): Promise<RepoCommitGateVerdict> {
		try {
			const manifest = await repoSnapshotManifest(input);
			if (!buildRepoCommitGateCommand(manifest.files.map((f) => f.path)))
				throw new Error("unsafe gate paths");
			if (turnContext && (!turnContext.runId || !turnContext.conversationId))
				throw new Error("Exact tree check has no captured computer scope");
			let inferredScope: ComputerWorkspaceScope = OPERATOR_COMPUTER_SCOPE;
			if (turnContext?.workItemId)
				inferredScope = { kind: "delegated-run", key: turnContext.workItemId };
			else if (turnContext?.sessionKey)
				inferredScope = computerWorkspaceScope({
					sessionKey: turnContext.sessionKey,
				});
			else if (
				turnContext &&
				turnContext.conversationId === `mcp-run:${turnContext.runId}`
			)
				inferredScope = {
					kind: "conversation",
					key: turnContext.conversationId,
				};
			else if (turnContext)
				throw new Error("Exact tree check has no captured computer scope");
			const scope = input.sourceScope ?? inferredScope;
			if (
				turnContext &&
				(scope.kind !== inferredScope.kind || scope.key !== inferredScope.key)
			)
				throw new Error(
					"Exact tree source scope does not match its captured turn",
				);
			const controller = this.computerEnvironment(scope, turnContext);
			const selected = await controller.selected();
			if (!selected || selected.preparation !== "repository")
				throw new Error(
					"Exact tree checks require the selected native repository",
				);
			const processId = `repo-check-${crypto.randomUUID()}`;
			const selection = {
				workstationId: selected.workstationId,
				leaseId: selected.leaseId,
			};
			const start = unknownRecord(
				await this.startWorkstationProcessTool(
					{
						...selection,
						processId,
						command: repoSnapshotCommand(manifest),
						cwd: selected.cwd,
						timeoutMs: 360_000,
						kind: "tests",
					},
					turnContext,
				),
			);
			if (start?.ok !== true || start.processId !== processId)
				throw new Error("Exact tree process was not admitted");
			const deadline = Date.now() + 365_000;
			let result: Record<string, unknown> = {};
			while (Date.now() < deadline) {
				const response =
					unknownRecord(
						await this.waitWorkstationJobTool(
							{
								...selection,
								jobId: processId,
								timeoutMs: 30_000,
								tailBytes: 65536,
							},
							turnContext,
						),
					) ?? {};
				if (response.ok === false)
					throw new Error("Exact tree process could not be observed");
				result = unknownRecord(response.job) ?? response;
				if (result.terminal === true) break;
				if (result.ok === false)
					throw new Error("Exact tree process could not be observed");
			}
			const verdict = classifyRepoCommitGateResult({
				...result,
				stdout: result.stdoutTail,
				stderr: result.stderrTail,
			});
			if (
				result.terminal !== true ||
				result.timedOut ||
				result.canceled ||
				!verdict.ok
			)
				return { ...verdict, ok: false };
			const receipt = readRepoSnapshotResult(
				typeof result.stdoutTail === "string" ? result.stdoutTail : "",
				manifest,
			);
			const evidence = unknownRecord(result.evidence);
			const refs = result.artifactRefs ?? evidence?.artifactRefs;
			const terminalEvidenceRef = Array.isArray(refs)
				? refs.find(
						(ref): ref is string =>
							typeof ref === "string" &&
							ref.startsWith("r2://") &&
							ref.endsWith("/evidence.json"),
					)
				: undefined;
			if (
				!receipt ||
				!terminalEvidenceRef ||
				unknownRecord(result.artifactWriteStatus)?.status !== "persisted"
			)
				throw new Error("Exact tree terminal evidence is unavailable");
			return {
				...verdict,
				validation: { ...receipt, processId, terminalEvidenceRef, exitCode: 0 },
			};
		} catch (error) {
			return {
				ok: false,
				ran: false,
				output: error instanceof Error ? error.message : String(error),
			};
		}
	},
	async startWorkstationProcessTool(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessStartInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return {
				ok: false,
				error: "Tedi identity is not resolved",
			};
		}
		const identity = resolveWorkstationTurnIdentity(
			await this.resolveWorkstationTurnBinding(turnContext),
			turnContext ?? undefined,
		);
		const request = withWorkstationTurnContext(input, identity);
		return startWorkstationProcess(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			request,
			{
				conversationProvenance: workstationProcessConversationProvenance(
					request,
					identity,
				),
			},
		);
	},
	async readWorkstationProcessTool(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessStatusInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return {
				ok: false,
				error: "Tedi identity is not resolved",
			};
		}
		const binding = await this.resolveWorkstationTurnBinding(turnContext);
		const result = await readWorkstationProcess(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			withWorkstationTurnContext(input, binding),
		);
		return this.recordWorkstationProcessArtifactRows(
			input,
			result,
			binding,
			turnContext,
		);
	},
	async waitWorkstationJobTool(
		this: RuntimeWorkstationHost,
		input: Omit<WorkstationProcessWaitInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug)
			return { ok: false, error: "Tedi identity is not resolved" };
		return waitWorkstationProcess(
			this.env as unknown as { ENVIRONMENT?: string; TEDI_SERVICE?: Fetcher },
			{ orgId, slug, tediId },
			withWorkstationTurnContext(
				{ ...input, processId: input.jobId },
				await this.resolveWorkstationTurnBinding(turnContext),
			),
		);
	},
	async readWorkstationJobTool(
		this: RuntimeWorkstationHost,
		input: Omit<WorkstationProcessStatusInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		const result = await this.readWorkstationProcessTool(
			{ ...input, processId: input.jobId },
			turnContext,
		);
		const record = unknownRecord(result);
		const jobResult = compactPublicWorkstationJobReadReceipt(
			record ?? { result },
		);
		return withCompletionEvidence(
			"read_execution",
			{ ...jobResult, jobId: input.jobId },
			{ key: `read_execution:${input.jobId}` },
		);
	},
	async cancelWorkstationProcessTool(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessCancelInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return {
				ok: false,
				error: "Tedi identity is not resolved",
			};
		}
		const binding = await this.resolveWorkstationTurnBinding(turnContext);
		const result = await cancelWorkstationProcess(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			withWorkstationTurnContext(input, binding),
		);
		return this.recordWorkstationProcessArtifactRows(
			input,
			result,
			binding,
			turnContext,
		);
	},
	async cancelWorkstationJobTool(
		this: RuntimeWorkstationHost,
		input: Omit<WorkstationProcessCancelInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		const result = await this.cancelWorkstationProcessTool(
			{ ...input, processId: input.jobId },
			turnContext,
		);
		const record = unknownRecord(result);
		const jobResult =
			unknownRecord(
				sanitizePublicWorkstationJobReceipt(record ?? { result }),
			) ?? {};
		return withCompletionEvidence(
			"cancel_execution",
			{ ...jobResult, jobId: input.jobId },
			{ key: `cancel_execution:${input.jobId}` },
		);
	},
	async resolveWorkstationTurnBinding(
		this: RuntimeWorkstationHost,
		turnContext?:
			| (WorkstationTurnContext & { platform?: HttpPlatformClient })
			| null,
	): Promise<ActiveTurnBinding | null> {
		if (turnContext === null) return null;
		const active = this.activeTurnBinding;
		const identity = resolveWorkstationTurnIdentity(active, turnContext);
		if (!identity) return null;
		if (turnContext?.platform)
			return { ...identity, platform: turnContext.platform };
		if (active && identity === active) return active;
		if (
			active?.runId === identity.runId &&
			active.conversationId === identity.conversationId
		) {
			return { ...active, ...identity };
		}
		const platform = await this.getPlatformClient();
		if (!platform) return null;
		return { ...identity, platform };
	},
	async recordWorkstationProcessArtifactRows(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessStatusInput | WorkstationProcessCancelInput,
		result: unknown,
		binding: ActiveTurnBinding | null,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		const resultRecord = unknownRecord(result);
		const job = unknownRecord(resultRecord?.job);
		if (!resultRecord || !job) return result;
		const existingPersistence = unknownRecord(job.artifactRowPersistence);
		if (
			existingPersistence?.status === "persisted" &&
			typeof existingPersistence.recorded === "number" &&
			existingPersistence.recorded > 0
		) {
			return result;
		}
		const evidence = unknownRecord(job.evidence) ?? undefined;
		const artifactRefs = stringArrayFromUnknown(job.artifactRefs);
		const evidenceRefs = stringArrayFromUnknown(evidence?.artifactRefs);
		const refs = artifactRefs.length > 0 ? artifactRefs : evidenceRefs;
		if (refs.length === 0) return result;

		const active = binding;
		const context = unknownRecord(job.context);
		const runId = resolveWorkstationProcessArtifactRunId({
			activeRunId: active?.runId,
			evidenceKernelRunId: evidence?.kernelRunId as string | undefined,
			evidenceWorkItemId: evidence?.workItemId as string | undefined,
			inputKernelRunId: input.kernelRunId,
			inputWorkItemId: input.workItemId,
		});
		const processId =
			identityValue(input.processId) ??
			identityValue(job.processId as string | undefined) ??
			identityValue(evidence?.processId as string | undefined);
		const tediId = identityValue(this.state.tediId);
		if (!runId || !processId || !tediId) return result;
		// A detached process read can retain its run ID in evidence after the
		// ambient turn has gone away. Only a matching dispatch identity may own
		// new artifact claims; never create another null-conversation row.
		const turnIdentity = resolveWorkstationTurnIdentity(
			active,
			turnContext ?? undefined,
		);
		const conversationId =
			turnIdentity?.runId === runId
				? identityValue(turnIdentity.conversationId)
				: undefined;
		if (!conversationId) return result;

		const platform = active?.platform ?? (await this.getPlatformClient());
		if (!platform) return result;
		const trustedPersistedIds = trustedPersistedWorkstationArtifactIds({
			persistedEvidenceReadback: resultRecord.persistedEvidenceReadback,
			persistence: existingPersistence ?? undefined,
			artifactRefs: refs,
			runId,
			processId,
		});
		const trustedExistingIds = trustedExistingWorkstationArtifactIds({
			persistence: existingPersistence ?? undefined,
			artifactRefs: refs,
			runId,
			processId,
		});

		const registration = await recordWorkstationProcessArtifactRefs({
			platform,
			tediId,
			conversationId,
			runId,
			processId,
			artifactRefs: refs,
			persistedArtifactIds: Array.from(
				new Set([...trustedExistingIds, ...trustedPersistedIds]),
			),
			evidence,
			traceBundleId:
				identityValue(input.traceBundleId) ??
				identityValue(context?.traceBundleId as string | undefined),
		});
		if (registration.artifactIds.length > 0) {
			this.recordPendingTraceIds(runId, [], registration.artifactIds);
		}
		return {
			...resultRecord,
			job: {
				...job,
				artifactRowPersistence: registration,
			},
		};
	},
};
