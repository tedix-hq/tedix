import { withCompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import type { FiberInspection } from "agents";
import {
	recordWorkstationProcessArtifactRefs,
	resolveWorkstationProcessArtifactRunId,
	trustedExistingWorkstationArtifactIds,
	trustedPersistedWorkstationArtifactIds,
} from "./artifact-recorder";
import type { HttpPlatformClient } from "./brain/platform-client";
import { type ComputerWorkspaceScope } from "./computer-workspace-scope";
import {
	computerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
} from "./computer-workspace-scope";
import type { AgentTediDO } from "./do";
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
	WorkstationReleaseInput,
	WorkstationRequestInput,
	WorkstationStatusInput,
} from "./workstation-inputs";
import {
	readWorkstationStatus,
	releaseWorkstation,
	requestWorkstation,
} from "./workstation-lease-tools";
import {
	compactPublicWorkstationJobReadReceipt,
	sanitizePublicWorkstationJobReceipt,
} from "./workstation-job-receipt";
import {
	reconcileWorkstationUntilSettled,
	type WorkstationProvisioningCheckpoint,
	workstationProvisioningStatusInput,
} from "./workstation-provisioning";
import {
	admitWorkstationProvisioning,
	isActiveWorkstationProvisioningFiber,
	latestWorkstationProvisioningFiber,
	observeWorkstationRefresh,
	shouldStartWorkstationProvisioningSuccessor,
	workstationProvisioningAttemptKey,
	workstationProvisioningBaseKey,
	workstationProvisioningFiberMetadata,
	workstationProvisioningFiberName,
} from "./workstation-provisioning-attempt";
import {
	resolveWorkstationTurnIdentity,
	withWorkstationTurnContext,
	workstationProcessConversationProvenance,
	type WorkstationTurnContext,
} from "./workstation-turn-context";
type ActiveTurnBinding = NonNullable<AgentTediDO["activeTurnBinding"]>;
function stringArrayFromUnknown(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

export interface RuntimeWorkstationHost {
	owner: object;
	ensureIdentity: AgentTediDO["ensureIdentity"];
	state: AgentTediDO["state"];
	env: AgentTediDO["env"];
	resolveWorkstationTurnBinding: AgentTediDO["resolveWorkstationTurnBinding"];
	readLatestWorkstationProvisioningFiber: AgentTediDO["readLatestWorkstationProvisioningFiber"];
	startWorkstationProvisioningFiber: AgentTediDO["startWorkstationProvisioningFiber"];
	inspectFiberByKey: AgentTediDO["inspectFiberByKey"];
	listFibers: AgentTediDO["listFibers"];
	startFiber: AgentTediDO["startFiber"];
	reconcileWorkstationUntilSettled: AgentTediDO["reconcileWorkstationUntilSettled"];
	recordWorkstationProcessArtifactRows: AgentTediDO["recordWorkstationProcessArtifactRows"];
	readWorkstationProcessTool: AgentTediDO["readWorkstationProcessTool"];
	cancelWorkstationProcessTool: AgentTediDO["cancelWorkstationProcessTool"];
	activeTurnBinding: AgentTediDO["activeTurnBinding"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	recordPendingTraceIds: AgentTediDO["recordPendingTraceIds"];
	computerWorkspace: AgentTediDO["computerWorkspace"];
	ctx: AgentTediDO["ctx"];
	requestWorkstationTool: AgentTediDO["requestWorkstationTool"];
	releaseWorkstationTool: AgentTediDO["releaseWorkstationTool"];
	readWorkstationStatusTool: AgentTediDO["readWorkstationStatusTool"];
	startWorkstationProcessTool: AgentTediDO["startWorkstationProcessTool"];
	readWorkstationJobTool: AgentTediDO["readWorkstationJobTool"];
	waitWorkstationJobTool: AgentTediDO["waitWorkstationJobTool"];
	cancelWorkstationJobTool: AgentTediDO["cancelWorkstationJobTool"];
	armComputerExecutionWake: AgentTediDO["armComputerExecutionWake"];
	assertChatTurnActive: AgentTediDO["assertChatTurnActive"];
	schedule: AgentTediDO["schedule"];
	subAgent: AgentTediDO["subAgent"];
	rearmComputerExecutionWake: AgentTediDO["rearmComputerExecutionWake"];
	dispatchComputerExecutionWake: AgentTediDO["dispatchComputerExecutionWake"];
	acceptRuntimeTurn: AgentTediDO["acceptRuntimeTurn"];
	recordWorkflowDispatch: AgentTediDO["recordWorkflowDispatch"];
	dispatchAdmittedChatWorkflow: AgentTediDO["dispatchAdmittedChatWorkflow"];
	name: AgentTediDO["name"];
	clearWorkflowDispatch: AgentTediDO["clearWorkflowDispatch"];
	workspaceAiTools: AgentTediDO["workspaceAiTools"];
	computerEnvironment: AgentTediDO["computerEnvironment"];
}
export const runtimeWorkstation = {
	async reconcileWorkstationUntilSettled(
		this: RuntimeWorkstationHost,
		input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
		options: {
			checkpoint: (value: WorkstationProvisioningCheckpoint) => void;
			signal?: AbortSignal;
		},
	): Promise<WorkstationProvisioningCheckpoint> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) throw new Error("Tedi identity is not resolved");
		return reconcileWorkstationUntilSettled(
			{
				env: this.env as unknown as {
					ENVIRONMENT?: string;
					TEDI_SERVICE?: Fetcher;
				},
				identity: { orgId, slug, tediId },
			},
			input,
			options,
		);
	},
	async requestWorkstationTool(
		this: RuntimeWorkstationHost,
		input: WorkstationRequestInput,
		turnContext?: WorkstationTurnContext | null,
		confirmed?: (receipt: unknown) => Promise<void>,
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
		const request = withWorkstationTurnContext(input, binding);
		const receipt = await requestWorkstation(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			request,
		);
		// Commit the exact acquisition before provisioning-fiber bookkeeping can await.
		await confirmed?.(receipt);
		const statusInput = workstationProvisioningStatusInput(receipt, request);
		if (!statusInput) return receipt;

		try {
			const previous = await this.readLatestWorkstationProvisioningFiber(
				statusInput.leaseId,
			);
			if (previous && isActiveWorkstationProvisioningFiber(previous)) {
				return {
					...(unknownRecord(receipt) ?? { result: receipt }),
					provisioningFiber: {
						accepted: false,
						fiberId: previous.fiberId,
						status: previous.status,
					},
				};
			}
			const fiber = await this.startWorkstationProvisioningFiber(
				statusInput,
				previous,
			);
			return {
				...(unknownRecord(receipt) ?? { result: receipt }),
				provisioningFiber: {
					accepted: fiber.accepted,
					fiberId: fiber.fiberId,
					status: fiber.status,
				},
			};
		} catch (error) {
			return {
				...(unknownRecord(receipt) ?? { result: receipt }),
				provisioningFiber: {
					accepted: false,
					error: error instanceof Error ? error.message : String(error),
					status: "error",
				},
			};
		}
	},
	async startWorkstationProvisioningFiber(
		this: RuntimeWorkstationHost,
		input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
		previous: FiberInspection | null,
		refreshKey?: string,
	) {
		return admitWorkstationProvisioning(this.owner, input.leaseId, {
			active: async () => {
				const [base, scoped] = await Promise.all([
					this.inspectFiberByKey(workstationProvisioningBaseKey(input.leaseId)),
					this.listFibers({
						name: workstationProvisioningFiberName(input.leaseId),
						status: ["pending", "running", "interrupted"],
						limit: 100,
					}),
				]);
				const active = [base, ...scoped].find(
					(fiber) => fiber && isActiveWorkstationProvisioningFiber(fiber),
				);
				if (!active && scoped.length === 100)
					throw new Error(
						"Provisioning admission cannot prove all prior fibers settled",
					);
				return active ?? null;
			},
			start: () =>
				this.startFiber(
					workstationProvisioningFiberName(input.leaseId),
					async (ctx) => {
						await this.reconcileWorkstationUntilSettled(input, {
							checkpoint: (value) => ctx.stash(value),
							signal: ctx.signal,
						});
					},
					{
						idempotencyKey:
							refreshKey ??
							workstationProvisioningAttemptKey(input.leaseId, previous),
						metadata: workstationProvisioningFiberMetadata(input, previous),
					},
				),
		});
	},
	async readLatestWorkstationProvisioningFiber(
		this: RuntimeWorkstationHost,
		leaseId: string,
	): Promise<FiberInspection | null> {
		const [baseAttempt, scopedAttempts] = await Promise.all([
			this.inspectFiberByKey(workstationProvisioningBaseKey(leaseId)),
			this.listFibers({
				limit: 1,
				name: workstationProvisioningFiberName(leaseId),
			}),
		]);
		return latestWorkstationProvisioningFiber(baseAttempt, scopedAttempts[0]);
	},
	async readWorkstationStatusTool(
		this: RuntimeWorkstationHost,
		input: WorkstationStatusInput,
		turnContext?: WorkstationTurnContext | null,
		timeoutMs?: number,
		refreshId?: string,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return { ok: false, error: "Tedi identity is not resolved" };
		}
		const binding = await this.resolveWorkstationTurnBinding(turnContext);
		const request = withWorkstationTurnContext(input, binding);
		// The durable fiber owns native recovery; foreground calls only observe it.
		if (refreshId)
			return observeWorkstationRefresh(
				{ leaseId: request.leaseId, refreshId },
				{
					inspect: (key) => this.inspectFiberByKey(key),
					latest: () =>
						this.readLatestWorkstationProvisioningFiber(request.leaseId),
					start: (key) =>
						this.startWorkstationProvisioningFiber(
							{
								...request,
								refreshId,
								attempt: 0,
								startedAt: Date.now(),
							},
							null,
							key,
						),
				},
			);
		const [result, fiber] = await Promise.all([
			readWorkstationStatus(
				this.env as unknown as {
					ENVIRONMENT?: string;
					TEDI_SERVICE?: Fetcher;
				},
				{ orgId, slug, tediId },
				request,
				{ timeoutMs },
			),
			this.readLatestWorkstationProvisioningFiber(request.leaseId),
		]);
		const resultRecord = unknownRecord(result);
		let provisioningFiber: Record<string, unknown> | null = fiber
			? {
					createdAt: fiber.createdAt,
					error: fiber.error,
					fiberId: fiber.fiberId,
					settledAt: fiber.settledAt,
					startedAt: fiber.startedAt,
					status: fiber.status,
				}
			: null;
		if (
			shouldStartWorkstationProvisioningSuccessor(
				fiber,
				resultRecord?.status,
				resultRecord?.ready,
				unknownRecord(resultRecord?.bootstrap)?.nextAction,
				unknownRecord(resultRecord?.bootstrap)?.lastBootstrapError,
			)
		) {
			try {
				const successor = await this.startWorkstationProvisioningFiber(
					request,
					fiber,
				);
				provisioningFiber = {
					accepted: successor.accepted,
					fiberId: successor.fiberId,
					resumedFromFiberId: fiber.fiberId,
					status: successor.status,
				};
			} catch (error) {
				provisioningFiber = {
					...provisioningFiber,
					resumeError: error instanceof Error ? error.message : String(error),
				};
			}
		}
		return {
			...(resultRecord ?? { result }),
			provisioningFiber,
		};
	},
	async releaseWorkstationTool(
		this: RuntimeWorkstationHost,
		input: WorkstationReleaseInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return { ok: false, error: "Tedi identity is not resolved" };
		}
		const result = await releaseWorkstation(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			withWorkstationTurnContext(
				input,
				await this.resolveWorkstationTurnBinding(turnContext),
			),
		);
		const record = unknownRecord(result);
		const workstation = unknownRecord(record?.workstation);
		const workstationLease = unknownRecord(record?.workstationLease);
		return {
			ok: record?.ok === true,
			leaseId: record?.leaseId ?? input.leaseId,
			leaseStatus: workstationLease?.status ?? null,
			alreadyReleased: record?.alreadyReleased === true,
			adapterCleanup: unknownRecord(record?.adapterCleanup)?.status ?? null,
			workstation:
				workstation && typeof workstation.id === "string"
					? {
							id: workstation.id,
							status: workstation.status ?? null,
						}
					: null,
			...(typeof record?.error === "string" ? { error: record.error } : {}),
		};
	},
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
