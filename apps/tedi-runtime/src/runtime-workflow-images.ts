import { readNativeWorkflowStatus } from "./workflow-status";
import { type TurnImagePart } from "@tedix/voice/stt";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import type {
	WorkflowImageCleanupAuthority,
	WorkflowImageCleanupInput,
	WorkflowImageCleanupObligation,
} from "./workflow-image-cleanup-authority";
import {
	describeWorkflowImages,
	persistWorkflowImages,
	type WorkflowImageRef,
} from "./workflow-image-handoff";
import type { RuntimeWorkflowHost } from "./runtime-workflow-host";

/** Image preparation and cleanup for admitted chat workflows. */
export const runtimeWorkflowImages = {
	imageCleanupJournal(this: RuntimeWorkflowHost): WorkflowImageCleanup {
		if (this.workflowImageCleanup) return this.workflowImageCleanup;
		const admission = () => {
			const current = this.runtimeAdmission();
			if (!current)
				throw new Error("Workflow image cleanup requires admitted custody");
			return current;
		};
		const assertOriginal = async (
			authority: WorkflowImageCleanupAuthority,
			input: WorkflowImageCleanupInput,
		) => {
			if (
				input.tediId !== this.state.tediId ||
				input.orgId !== this.state.orgId ||
				authority.runId !==
					`workflow-image-cleanup:${encodeURIComponent(input.runId)}`
			)
				throw new Error("Workflow image cleanup owner changed");
			const accepted = await admission().assertOriginalClaim({
				runId: authority.runId,
				sessionKey: input.sessionKey,
				input,
			});
			if (
				accepted.requestHash !== authority.requestHash ||
				accepted.generation !== authority.generation
			)
				throw new Error("Workflow image cleanup original authority changed");
		};
		this.workflowImageCleanup = new WorkflowImageCleanup({
			storage: this.ctx.storage,
			owner: () => ({ tediId: this.state.tediId, orgId: this.state.orgId }),
			admitCleanup: async (input) => {
				const gate = admission();
				const original = await gate.assertAcceptedTurn({
					runId: input.runId,
					sessionKey: input.sessionKey,
				});
				if (
					original.owner.tediId !== input.tediId ||
					original.owner.orgId !== input.orgId
				)
					throw new Error("Workflow image cleanup original owner changed");
				const runId = `workflow-image-cleanup:${encodeURIComponent(input.runId)}`;
				const { accepted } = await gate.beginAcceptedTurn({
					runId,
					sessionKey: input.sessionKey,
					principalId: original.principalId,
					input,
					expectedGeneration: original.generation,
				});
				const rechecked = await gate.assertAcceptedTurn({
					runId: input.runId,
					sessionKey: input.sessionKey,
					inputHash: original.inputHash,
					principalId: original.principalId,
				});
				if (
					rechecked.requestHash !== original.requestHash ||
					rechecked.generation !== original.generation
				)
					throw new Error("Workflow image original accepted authority changed");
				return {
					runId,
					generation: accepted.generation,
					requestHash: accepted.requestHash,
				};
			},
			assertCleanupOriginal: assertOriginal,
			assertCleanupActive: async (authority, input) => {
				await assertOriginal(authority, input);
				const accepted = await admission().assertAcceptedTurn({
					runId: authority.runId,
					sessionKey: input.sessionKey,
					input,
				});
				const journalKey = `workflow-image-cleanup:${input.runId}`;
				const hadJournal = !!this.ctx.storage.kv.get(journalKey);
				return () => {
					const current =
						this.ctx.storage.kv.get<WorkflowImageCleanupObligation>(journalKey);
					if (hadJournal && !current)
						throw new Error("Workflow image cleanup journal missing");
					if (current) {
						const {
							authority: savedAuthority,
							dispatchRequested: _dispatch,
							terminalIntent: _terminal,
							page: _page,
							completed: _completed,
							...savedInput
						} = current;
						if (
							current.completed ||
							JSON.stringify(savedInput) !== JSON.stringify(input) ||
							JSON.stringify(savedAuthority) !== JSON.stringify(authority)
						)
							throw new Error("Workflow image cleanup journal changed");
					}
					if (
						input.tediId !== this.state.tediId ||
						input.orgId !== this.state.orgId
					)
						throw new Error("Workflow image cleanup owner changed");
					admission().assertAcceptedTurnSync({
						runId: authority.runId,
						expected: accepted,
					});
				};
			},
			completeCleanup: async (authority, input, receipt) => {
				await assertOriginal(authority, input);
				const row = await this.ctx.storage.get<WorkflowImageCleanupObligation>(
					`workflow-image-cleanup:${input.runId}`,
				);
				if (
					!row ||
					JSON.stringify({
						kind: row.kind,
						tediId: row.tediId,
						orgId: row.orgId,
						runId: row.runId,
						workflowInstanceId: row.workflowInstanceId,
						sessionKey: row.sessionKey,
						refs: row.refs,
						intent: row.intent,
					}) !== JSON.stringify(input) ||
					JSON.stringify(row.authority) !== JSON.stringify(authority) ||
					row.page?.stage !== "acknowledged" ||
					row.page.truncated ||
					JSON.stringify({
						keys: row.page.keys,
						cursor: row.page.cursor,
						nextCursor: row.page.nextCursor,
						truncated: row.page.truncated,
					}) !== JSON.stringify(receipt)
				)
					throw new Error(
						"Workflow image cleanup final acknowledgment unavailable",
					);
				await this.completeRuntimeTurn(authority.runId, authority.runId, {
					input,
					receipt,
				});
			},
			bucket: () => this.env.TEDI_STORAGE,
			nativeStatus: (id) =>
				readNativeWorkflowStatus(this.env.CHAT_TURN_WORKFLOW, id),
			canceled: (runId) => this.isWorkflowRunCanceled(runId),
			scheduleRetry: async (input) => {
				const row = await this.ctx.storage.get<WorkflowImageCleanupObligation>(
					`workflow-image-cleanup:${input.runId}`,
				);
				if (!row || row.workflowInstanceId !== input.workflowInstanceId)
					throw new Error(
						"Workflow image cleanup retry lacks original authority",
					);
				const {
					authority,
					dispatchRequested: _dispatch,
					terminalIntent: _intent,
					page: _page,
					completed: _completed,
					...originalInput
				} = row;
				await assertOriginal(authority, originalInput);
				await admission().assertAcceptedTurn({
					runId: authority.runId,
					sessionKey: row.sessionKey,
					input: originalInput,
				});
				return this.schedule(60, "cleanupChatWorkflowImages", input, {
					retry: { maxAttempts: 3 },
				});
			},
		});
		return this.workflowImageCleanup;
	},

	/** Native conversation images outlive one model round so transcript replay can resolve the same bytes. */

	async prepareNativeConversationImages(
		this: RuntimeWorkflowHost,
		input: {
			runId: string;
			operationId: string;
			sessionKey: string;
			images: TurnImagePart[];
		},
	): Promise<WorkflowImageRef[]> {
		await this.assertChatTurnActive(input.runId);
		const admission = this.runtimeAdmission();
		if (!admission)
			throw new Error("Native image upload requires admitted custody");
		const original = await admission.assertAcceptedTurn({
			runId: input.runId,
			sessionKey: input.sessionKey,
		});

		if (!this.state.tediId || !this.state.orgId)
			throw new Error(
				"Native image ownership requires authenticated tedi and organization",
			);
		const refs = await describeWorkflowImages(
			this.state.tediId,
			input.runId,
			input.images,
		);
		await this.enrollFacetDispatchRun(input.runId);
		if (
			this.state.tediId !== original.owner.tediId ||
			this.state.orgId !== original.owner.orgId
		)
			throw new Error("Native image original owner changed");
		admission.assertAcceptedTurnSync({
			runId: input.runId,
			expected: original,
		});
		const owner = {
			tediId: this.state.tediId,
			orgId: this.state.orgId,
			runId: input.runId,
			operationId: input.operationId,
			sessionKey: input.sessionKey,
			refs,
		};
		const key = `pi-native-image-owner:${encodeURIComponent(input.runId)}`;
		this.ctx.storage.transactionSync(() => {
			const prior = this.ctx.storage.kv.get<typeof owner>(key);
			if (prior && JSON.stringify(prior) !== JSON.stringify(owner))
				throw new Error(
					"Native image operation changed immutable ownership or descriptors",
				);
			if (!prior) this.ctx.storage.kv.put(key, owner);
		});
		await this.assertChatTurnActive(input.runId);
		const persisted = await persistWorkflowImages(
			this.env.TEDI_STORAGE,
			this.state.tediId,
			input.runId,
			input.images,
			async () => {
				await this.assertChatTurnActive(input.runId);
				const current = await admission.assertAcceptedTurn({
					runId: input.runId,
					sessionKey: input.sessionKey,
					inputHash: original.inputHash,
					principalId: original.principalId,
				});
				if (
					current.requestHash !== original.requestHash ||
					current.generation !== original.generation
				)
					throw new Error("Native image accepted authority changed");
				return () => {
					const stored = this.ctx.storage.kv.get(key);
					if (
						JSON.stringify(stored) !== JSON.stringify(owner) ||
						this.state.tediId !== owner.tediId ||
						this.state.orgId !== owner.orgId
					)
						throw new Error("Native image ownership changed");
					if (this.ctx.storage.kv.get(`wfcancel:${input.runId}`))
						throw new Error(
							`Chat inference denied for canceled or stopped run: ${input.runId}`,
						);
					// No await after the final physical-owner and current-generation checks.
					admission.assertAcceptedTurnSync({
						runId: input.runId,
						expected: original,
					});
				};
			},
		);
		if (JSON.stringify(persisted) !== JSON.stringify(refs))
			throw new Error(
				"Native image manifest differs from admitted descriptors",
			);
		return refs;
	},

	/** Durable ownership/descriptors precede every private write; bytes stay outside DO state. */

	async prepareWorkflowImages(
		this: RuntimeWorkflowHost,
		runId: string,
		workflowInstanceId: string,
		images: TurnImagePart[],
		sessionKey: string,
	): Promise<WorkflowImageRef[]> {
		if (!images.length) {
			await this.imageCleanupJournal().claim(
				runId,
				workflowInstanceId,
				[],
				sessionKey,
			);
			return [];
		}
		await this.assertChatTurnActive(runId);
		const admission = this.runtimeAdmission();
		if (!admission)
			throw new Error("Workflow image upload requires admitted custody");
		const original = await admission.assertAcceptedTurn({ runId, sessionKey });
		const refs = await describeWorkflowImages(this.state.tediId, runId, images);
		try {
			await this.imageCleanupJournal().claim(
				runId,
				workflowInstanceId,
				refs,
				sessionKey,
			);
		} catch (error) {
			if (error instanceof Error && error.message === "workflow_image_conflict")
				throw error;
			throw new Error(
				`Cannot dispatch tedi run ${runId}: durable context unavailable`,
				{ cause: error },
			);
		}
		return persistWorkflowImages(
			this.env.TEDI_STORAGE,
			this.state.tediId,
			runId,
			images,
			async () => {
				const assertUpload =
					await this.imageCleanupJournal().assertUploadReady(runId);
				const current = await admission.assertAcceptedTurn({
					runId,
					sessionKey,
					inputHash: original.inputHash,
					principalId: original.principalId,
				});
				if (
					current.requestHash !== original.requestHash ||
					current.generation !== original.generation
				)
					throw new Error("Workflow image original upload authority changed");
				return () => {
					assertUpload();
					const row = this.ctx.storage.kv.get<WorkflowImageCleanupObligation>(
						`workflow-image-cleanup:${runId}`,
					);
					if (
						!row ||
						row.page ||
						row.completed ||
						row.tediId !== this.state.tediId ||
						row.orgId !== this.state.orgId ||
						row.runId !== runId ||
						row.workflowInstanceId !== workflowInstanceId ||
						row.sessionKey !== sessionKey ||
						JSON.stringify(row.refs) !== JSON.stringify(refs) ||
						row.authority.runId !==
							`workflow-image-cleanup:${encodeURIComponent(runId)}`
					)
						throw new Error("Workflow image upload ownership changed");
					// Cancellation stops new writes, while cleanup retains its independent delete authority.
					if (this.ctx.storage.kv.get(`wfcancel:${runId}`))
						throw new Error(
							`Chat inference denied for canceled or stopped run: ${runId}`,
						);
					admission.assertAcceptedTurnSync({ runId, expected: original });
					const cleanup = admission.assertAcceptedTurnSync({
						runId: row.authority.runId,
					});
					if (
						cleanup.requestHash !== row.authority.requestHash ||
						cleanup.generation !== row.authority.generation ||
						cleanup.sessionKey !== sessionKey ||
						cleanup.owner.tediId !== row.tediId ||
						cleanup.owner.orgId !== row.orgId
					)
						throw new Error("Workflow image cleanup upload authority changed");
				};
			},
		);
	},

	/** Existing scheduled deliveries remain valid; failed cleanup stays journaled for maintenance. */

	async cleanupChatWorkflowImages(
		this: RuntimeWorkflowHost,
		input: {
			workflowInstanceId: string;
			runId: string;
			intent: "terminal" | "cancelled";
			attempt?: number;
		},
	): Promise<void> {
		await this.imageCleanupJournal().terminal(input);
	},
};
