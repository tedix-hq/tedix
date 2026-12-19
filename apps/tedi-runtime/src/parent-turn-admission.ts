import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { ChatTurnParams, FacetWorkflowTurnInput } from "./chat-turn-input";
import {
	isDuplicateWorkflowInstanceError,
	WorkflowDispatchError,
	workflowDispatchDiagnostics,
} from "./durable-messages-send";
import {
	isMissingWorkflowInstanceError,
	readNativeWorkflowStatus,
} from "./workflow-status";
import { buildRunId } from "./ledger-turn-identity";
import {
	maintenanceCompletionReceiptHash,
	type MaintenanceEffectReceipt,
} from "./pi-parent-maintenance";
import type {
	ParentServiceAdmissionHost,
	ParentServiceClaim,
	ParentServiceOperation,
} from "./pi-parent-service-admission";
import {
	readStoredRuntimeAdmission,
	RuntimeAdmissionDO,
} from "./runtime-admission-do";
import { runtimeFailureClasses } from "./runtime-failure-classification";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import { type NativeRootProof } from "./runtime-inference-origin";
import type { RuntimeParentTurnsHost } from "./runtime-parent-turns";

const DISPATCH_FIELD = /^[A-Za-z][A-Za-z0-9]{0,47}$/;

/** Top-level journal field names that differ; values are never reported. */
function changedDispatchFields(
	prior: { params: object; id: string },
	next: { params: object; id: string },
): string[] {
	const before = (prior.params ?? {}) as Record<string, unknown>;
	const after = next.params as Record<string, unknown>;
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
	const changed = keys.filter(
		(field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
	);
	if (prior.id !== next.id) changed.push("id");
	// Key order alone can change the serialized journal.
	if (!changed.length && JSON.stringify(before) !== JSON.stringify(after))
		changed.push("fieldOrder");
	return changed
		.map((field) => (DISPATCH_FIELD.test(field) ? field : "unnamed"))
		.slice(0, 12);
}

export const parentTurnAdmission = {
	parentServiceRunId(
		this: RuntimeParentTurnsHost,
		operation: ParentServiceOperation,
	): string {
		return operation.kind === "telegram"
			? buildRunId(this.state.tediId, operation.operationId, "chat")
			: operation.operationId;
	},
	parentServiceAdmission(
		this: RuntimeParentTurnsHost,
	): ParentServiceAdmissionHost {
		const selected = (claim?: ParentServiceClaim) => {
			const admission = this.runtimeAdmission();
			if (claim !== undefined && Boolean(admission) !== Boolean(claim))
				throw new Error("Parent service admission selection changed");
			return admission;
		};
		return {
			assertRuntimeActive: async () => {
				const admission = selected();
				if (admission && admission.read()?.state !== "active")
					throw new Error("Parent service runtime is inactive");
			},
			admitAccepted: async (operation) => {
				const admission = selected();
				if (!admission) return null;
				const current = admission.read();
				if (!current || current.state !== "active")
					throw new Error("Parent service runtime is inactive");
				const runId = this.parentServiceRunId(operation);
				const prior = admission.gate.claim(runId);
				const result = await admission.beginAcceptedTurn({
					runId,
					sessionKey: operation.sessionKey ?? operation.operationId,
					principalId: this.state.tediId,
					input: operation,
					expectedGeneration: prior?.generation ?? current.generation,
				});
				return { generation: result.accepted.generation };
			},
			assertOriginal: async (operation, claim) => {
				const admission = selected(claim);
				if (!admission) return;
				const accepted = await admission.assertOriginalClaim({
					runId: this.parentServiceRunId(operation),
					input: operation,
				});
				if (accepted.generation !== claim!.generation)
					throw new Error("Parent service original generation changed");
			},
			assertActive: async (operation, claim) => {
				const admission = selected(claim);
				if (!admission) return;
				const accepted = await admission.assertAcceptedTurn({
					runId: this.parentServiceRunId(operation),
					sessionKey: operation.sessionKey ?? operation.operationId,
					input: operation,
				});
				if (accepted.generation !== claim!.generation)
					throw new Error("Parent service generation changed");
			},
			completeOriginal: async (operation, claim, receipt) => {
				const admission = selected(claim);
				if (!admission) return;
				const runId = this.parentServiceRunId(operation);
				const accepted = await admission.assertOriginalClaim({
					runId,
					input: operation,
				});
				if (accepted.generation !== claim!.generation)
					throw new Error("Parent service original generation changed");
				if (
					operation.kind === "telegram" &&
					!(await this.ctx.storage.get(`runtime-admission-settlement:${runId}`))
				)
					throw new Error("Telegram original ledger is unsettled");
				if (receipt.terminal !== "completed")
					throw new Error("Service terminal receipt is invalid");
				if (operation.kind === "telegram") {
					const journal = await this.ctx.storage.get<{
						operation: ParentServiceOperation;
						claim: ParentServiceClaim;
						stage: string;
						chunks?: string[];
						nextChunk: number;
						messageIds: string[];
					}>(`tedix:pi:telegram:reply:${operation.operationId}`);
					if (
						!journal ||
						!["answered", "completed"].includes(journal.stage) ||
						!Array.isArray(journal.chunks) ||
						!Array.isArray(journal.messageIds) ||
						journal.nextChunk !== journal.chunks.length ||
						journal.messageIds.length !== journal.chunks.length ||
						journal.messageIds.some(
							(id) => typeof id !== "string" || !id.trim(),
						) ||
						journal.claim?.generation !== accepted.generation
					)
						throw new Error(
							"Original Telegram send acknowledgments are unsettled",
						);
					await admission.assertOriginalClaim({
						runId,
						input: journal.operation,
					});
					const expectedHash = await this.runtimeReceiptHash({
						operationId: operation.operationId,
						messageIds: journal.messageIds,
						nextChunk: journal.nextChunk,
					});
					if (receipt.receiptHash !== expectedHash)
						throw new Error("Original Telegram acknowledgment hash changed");
				}
				if (operation.kind === "maintenance") {
					const fire = await this.ctx.storage.get<{
						operation: ParentServiceOperation;
						claim: ParentServiceClaim;
						stage: string;
						effectReceipt?: MaintenanceEffectReceipt;
					}>(`tedix:pi:maintenance:fire:${operation.operationId}`);
					const actual = await this.ctx.storage.get<{
						operation: ParentServiceOperation;
						stage: string;
						receipt?: MaintenanceEffectReceipt;
						evidence?: unknown;
					}>(`tedix:pi:maintenance:effect:${operation.operationId}`);
					if (
						!fire ||
						!["acknowledged", "completed"].includes(fire.stage) ||
						!fire.effectReceipt ||
						fire.claim?.generation !== accepted.generation ||
						!actual ||
						actual.stage !== "acknowledged" ||
						!actual.receipt ||
						!actual.evidence ||
						JSON.stringify(actual.receipt) !==
							JSON.stringify(fire.effectReceipt)
					)
						throw new Error("Original maintenance effect journal is unsettled");
					await admission.assertOriginalClaim({ runId, input: fire.operation });
					await admission.assertOriginalClaim({
						runId,
						input: actual.operation,
					});
					if (
						actual.receipt.receiptHash !==
							(await this.runtimeReceiptHash(actual.evidence)) ||
						receipt.receiptHash !==
							(await maintenanceCompletionReceiptHash(
								operation,
								actual.receipt,
							))
					)
						throw new Error("Original maintenance effect receipt changed");
				}
				await this.completeRuntimeTurn(runId, operation.operationId, receipt);
			},
		};
	},
	async runtimeReceiptHash(
		this: RuntimeParentTurnsHost,
		value: unknown,
	): Promise<string> {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(JSON.stringify(value)),
		);
		return Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
	},
	async completeRuntimeTurn(
		this: RuntimeParentTurnsHost,
		runId: string,
		sourceId: string,
		receipt: unknown,
	): Promise<void> {
		const admission = this.runtimeAdmission();
		if (!admission) return;
		const accepted = await admission.recordTerminalReceipt(runId, {
			sourceId,
			receipt,
		});
		const claim = {
			turnId: runId,
			requestHash: accepted.requestHash,
			generation: accepted.generation,
			submissionId: sourceId,
		};
		const evidence = await admission.prepareEvidence("complete", claim);
		admission.gate.completeTurn({ ...claim, evidence });
	},
	runtimeAdmission(this: RuntimeParentTurnsHost): RuntimeAdmissionDO | null {
		if (!readStoredRuntimeAdmission(this.ctx.storage, this.ctx.id.toString()))
			return null;
		if (!this.state.tediId || !this.state.orgId)
			throw new Error("Runtime admission requires stored tenant identity");
		return new RuntimeAdmissionDO(this.ctx.storage, {
			tediId: this.state.tediId,
			orgId: this.state.orgId,
			objectId: this.ctx.id.toString(),
		});
	},
	async dispatchAdmittedChatWorkflow(
		this: RuntimeParentTurnsHost,
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams & Pick<FacetWorkflowTurnInput, "operatorConsent">,
		options: {
			id: string;
			agentBinding: "TEDI_AGENT";
			/** The start watchdog saw no native instance: recheck a recorded start. */
			reconfirmStarted?: boolean;
		},
	): Promise<void> {
		const admission = this.runtimeAdmission();
		const key = `runtime-admission-workflow:${params.runId}`;
		const startedKey = `runtime-admission-workflow-started:${params.runId}`;
		const assertAdmitted = async (phase: "before_journal" | "before_start") => {
			try {
				await admission?.assertAcceptedTurn({
					runId: params.runId,
					sessionKey: params.sessionKey,
				});
			} catch (error) {
				throw new WorkflowDispatchError(
					error instanceof Error ? error.message : "Runtime admission denied",
					"admission_denied",
					{ phase },
					{ cause: error },
				);
			}
		};
		// Storage failures carry the journal stage they could not write, so a
		// reset DO no longer surfaces as an unclassified dispatch failure.
		const journal = async <T>(
			stage: "dispatching" | "dispatched",
			write: () => Promise<T>,
		) => {
			try {
				return await write();
			} catch (error) {
				if (error instanceof WorkflowDispatchError) throw error;
				const failure = new WorkflowDispatchError(
					error instanceof Error ? error.message : "Dispatch journal failed",
					"journal_write_failed",
					{ stage },
					{ cause: error },
				);
				console.warn("[isolate.do] workflow dispatch journal write failed", {
					component: "tedi-runtime",
					...workflowDispatchDiagnostics(failure),
					exception: exceptionTopology(error),
					...runtimeFailureClasses(error),
				});
				throw failure;
			}
		};
		await assertAdmitted("before_journal");
		// The journal also binds evaluation evidence when admission is not configured.
		const dispatch = await journal("dispatching", () =>
			this.ctx.storage.transaction(async (storage) => {
				const prior = await storage.get<{
					params: typeof params;
					id: string;
					stage: string;
				}>(key, { noCache: true });
				if (prior) {
					const changedFields = changedDispatchFields(prior, {
						params,
						id: options.id,
					});
					if (changedFields.length)
						throw new WorkflowDispatchError(
							"Original admitted workflow dispatch changed",
							"original_dispatch_changed",
							{ changedFields },
						);
					if (
						!options.reconfirmStarted &&
						(prior.stage === "dispatched" ||
							(await storage.get(startedKey)) === prior.id)
					)
						return "done";
					return "uncertain";
				}
				await storage.put(
					key,
					{ params, id: options.id, stage: "dispatching" },
					{ noCache: true },
				);
				return "dispatch";
			}),
		);
		if (dispatch === "done") return;
		// The original input stays immutable. Record only the instance id after
		// start; if this write fails, redelivery checks the native instance.
		const recordStarted = async () => {
			await journal("dispatched", () =>
				this.ctx.storage.put(startedKey, options.id),
			).catch(() => undefined);
		};
		// The instance id is deterministic, so the native service is the receipt
		// for an earlier dispatch whose outcome this journal did not record.
		const nativeReceipt = async () => {
			try {
				await readNativeWorkflowStatus(this.env[binding], options.id);
				return "exists" as const;
			} catch (error) {
				return isMissingWorkflowInstanceError(error)
					? ("not_found" as const)
					: ("lookup_failed" as const);
			}
		};
		if (dispatch === "uncertain") {
			const receipt = await nativeReceipt();
			if (receipt === "exists") {
				await recordStarted();
				return;
			}
			// Only a failed lookup stays uncertain. A missing instance was never
			// started (an interrupted or rejected start), so it starts now under
			// the same deterministic id; a concurrent start surfaces as a
			// duplicate instance, which callers already treat as accepted.
			if (receipt === "lookup_failed")
				throw new WorkflowDispatchError(
					"Original native workflow dispatch remains uncertain",
					"native_receipt_unconfirmed",
					{ receipt },
				);
		}
		await assertAdmitted("before_start");
		try {
			await this.runWorkflow(binding, params, {
				id: options.id,
				agentBinding: options.agentBinding,
			});
		} catch (error) {
			const receipt = isDuplicateWorkflowInstanceError(error)
				? undefined
				: await nativeReceipt();
			if (receipt === "exists") {
				await recordStarted();
				return;
			}
			// Redelivery checks the native receipt using the original journal.
			throw new WorkflowDispatchError(
				error instanceof Error ? error.message : "Native workflow start failed",
				"native_start_failed",
				receipt ? { receipt } : {},
				{ cause: error },
			);
		}
		await recordStarted();
	},
	async acceptRuntimeTurn(
		this: RuntimeParentTurnsHost,
		runId: string,
		sessionKey: string,
		input: unknown,
		reuseAccepted = false,
	): Promise<void> {
		const admission = this.runtimeAdmission();
		if (!admission) return;
		const original = admission.gate.claim(runId);
		if (reuseAccepted && original) {
			await admission.assertAcceptedTurn({ runId, sessionKey });
			return;
		}
		const current = admission.read();
		if (!current || current.state !== "active")
			throw new Error("Runtime admission denies new work");
		await admission.beginAcceptedTurn({
			runId,
			sessionKey,
			principalId: this.state.tediId,
			input: JSON.parse(JSON.stringify(input)),
			expectedGeneration: original?.generation ?? current.generation,
		});
		await admission.assertAcceptedTurn({ runId, sessionKey });
	},
	/** Child custody comes from this actual registered facet and accepted parent turn. */
	async getFacetAdmissionCustody(
		this: RuntimeParentTurnsHost,
		input: {
			className: string;
			name: string;
			objectId: string;
			runId: string;
			sessionKey: string;
		},
	) {
		const admission = this.runtimeAdmission();
		const accepted = await admission?.assertAcceptedTurn({
			runId: input.runId,
			sessionKey: input.sessionKey,
		});
		if (
			![
				"ConversationFacet",
				"JudgeSessionFacet",
				"SynthesisSessionFacet",
			].includes(input.className)
		)
			throw new Error("Unrecognized cognitive facet custody");
		const row = this.ctx.storage.sql
			.exec<{ identity_version: string | null; identity_name: string | null }>(
				"SELECT identity_version,identity_name FROM cf_agents_sub_agents WHERE class=? AND name=?",
				input.className,
				input.name,
			)
			.toArray()[0];
		if (!row) throw new Error("Facet custody is not registered");
		const identityName =
			row.identity_version === "path-v2"
				? row.identity_name
				: row.identity_version === null || row.identity_version === "legacy"
					? input.name
					: null;
		if (
			!identityName ||
			durableObjectIdFromName(
				this.env.TEDI_AGENT,
				this.env,
				identityName,
			).toString() !== input.objectId
		)
			throw new Error("Facet physical custody mismatch");
		const root: NativeRootProof = {
			owner: {
				orgId: this.state.orgId,
				tediId: this.state.tediId,
				objectId: this.ctx.id.toString(),
			},
			objectName: this.name,
			className: "AgentTediDO",
			path: [],
			generation: accepted?.generation ?? 0,
			...(accepted ? { accepted } : {}),
		};
		// The awaited original claim check is followed by one final local check.
		if (accepted)
			admission!.assertAcceptedTurnSync({
				runId: accepted.runId,
				expected: accepted,
			});
		if (!admission)
			return {
				enabled: false as const,
				root,
				custody: {
					parentPath: [...this.selfPath],
					facetName: input.name,
					identityName,
					objectId: input.objectId,
				},
			};
		return {
			root,
			enabled: true as const,
			owner: { ...admission!.owner, objectId: input.objectId },
			parentGeneration: accepted!.generation,
			principalId: accepted!.principalId,
			custody: {
				parentPath: [...this.selfPath],
				facetName: input.name,
				identityName,
				objectId: input.objectId,
			},
		};
	},
	/** Recovery is additional inference: require durable admission and no cancel. */
	async canRecoverChatTurn(
		this: RuntimeParentTurnsHost,
		runId: string,
	): Promise<boolean> {
		if (!runId || (await this.ctx.storage.get(`wfcancel:${runId}`)))
			return false;
		await this.assertChatTurnActive(runId);
		return true;
	},
	async recordAlarmMemoryLimitResetTelemetry(
		this: RuntimeParentTurnsHost,
		payload: Record<string, unknown>,
	): Promise<void> {
		try {
			await this.ensureIdentity();
			const { tediId, slug } = this.state;
			if (!tediId) return;
			const platform = await this.getPlatformClient();
			if (!platform) return;
			const now = Date.now();
			const runId = buildRunId(
				tediId,
				`alarm_memory_limit_reset_${now}`,
				"diagnostic",
			);
			const strikes =
				typeof payload.strikes === "number" && Number.isFinite(payload.strikes)
					? payload.strikes
					: undefined;
			const limit =
				typeof payload.limit === "number" && Number.isFinite(payload.limit)
					? payload.limit
					: undefined;
			await platform.recordRuntimeEvent({
				id: `${runId}:alarm-memory-limit-reset`,
				tediId,
				kind: "runtime.health_changed",
				conversationId: buildTediConversationId({
					tediRef: slug || tediId,
					sessionKey: DEFAULT_SESSION_KEY,
				}),
				runId,
				sequence: 790,
				payload: {
					source: "cloudflare-agents-alarm",
					phase: "memory_limit_reset",
					...(strikes !== undefined ? { strikes } : {}),
					...(limit !== undefined ? { limit } : {}),
					...(typeof payload.sealed === "boolean"
						? { sealed: payload.sealed }
						: {}),
					...(typeof payload.error === "string"
						? { error: payload.error }
						: {}),
				},
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date(now).toISOString(),
			});
		} catch (err) {
			logTediRuntimeFailure("tedi.runtime.alarm_telemetry_failed", err);
		}
	},
};
