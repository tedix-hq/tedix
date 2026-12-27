import type { FiberInspection } from "agents";
import { unknownRecord } from "./facet-turn-context";
import type { RuntimeWorkstationLeaseHost } from "./runtime-workstation-host";
import type {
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
	withWorkstationTurnContext,
	type WorkstationTurnContext,
} from "./workstation-turn-context";

export const runtimeWorkstationLease = {
	async reconcileWorkstationUntilSettled(
		this: RuntimeWorkstationLeaseHost,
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
		this: RuntimeWorkstationLeaseHost,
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
		this: RuntimeWorkstationLeaseHost,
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
		this: RuntimeWorkstationLeaseHost,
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
		this: RuntimeWorkstationLeaseHost,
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
				{
					leaseId: request.leaseId,
					refreshId,
					preparation: request.preparation,
				},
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
		this: RuntimeWorkstationLeaseHost,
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
};
