import {
	assertActiveCleanup,
	assertOriginalCleanup,
	cleanupInput,
	validateCleanupAuthority,
	validateCleanupRefs,
	WORKFLOW_IMAGE_CLEANUP_PREFIX,
	type ImageCleanupIntent,
	type ImageCleanupResult,
	type WorkflowImageCleanupDependencies,
	type WorkflowImageCleanupInput,
	type WorkflowImageCleanupObligation,
	type WorkflowImageMarker,
} from "./workflow-image-cleanup-authority";
import {
	logCleanupFailure,
	redriveWorkflowImageCleanup,
	sweepWorkflowImages,
} from "./workflow-image-cleanup-sweeps";
import type { WorkflowImageRef } from "./workflow-image-handoff";

/** Compact obligations survive partial R2 writes and exhausted scheduler delivery. */
export class WorkflowImageCleanup {
	private readonly writers = new Map<string, Promise<unknown>>();
	constructor(private readonly deps: WorkflowImageCleanupDependencies) {}

	/** Caller dispatch and cleanup share one owner-run queue, including awaited R2 work. */
	async withRun<T>(runId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.writers.get(runId) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(operation);
		this.writers.set(runId, next);
		try {
			return await next;
		} finally {
			if (this.writers.get(runId) === next) this.writers.delete(runId);
		}
	}

	/** Immutable independent cleanup authority is persisted before the first upload. */
	async claim(
		runId: string,
		workflowInstanceId: string,
		refs: WorkflowImageRef[],
		sessionKey: string,
	): Promise<void> {
		const { tediId, orgId } = this.deps.owner();
		validateCleanupRefs(tediId, runId, refs);
		if (!orgId || !sessionKey || !workflowInstanceId)
			throw new Error("workflow_image_owner_invalid");
		const input: WorkflowImageCleanupInput = {
			kind: "workflow_image_cleanup",
			tediId,
			orgId,
			runId,
			workflowInstanceId,
			sessionKey,
			refs,
			intent: "uploaded_images",
		};
		const key = `${WORKFLOW_IMAGE_CLEANUP_PREFIX}${runId}`;
		const existing =
			await this.deps.storage.get<WorkflowImageCleanupObligation>(key);
		const marker = await this.deps.storage.get<WorkflowImageMarker>(
			`wfimages:${runId}`,
		);
		if (
			marker &&
			(marker.workflowInstanceId !== workflowInstanceId ||
				marker.hasImages !== refs.length > 0 ||
				JSON.stringify(marker.refs) !== JSON.stringify(refs))
		)
			throw new Error("workflow_image_conflict");
		if (existing) {
			if (JSON.stringify(cleanupInput(existing)) !== JSON.stringify(input))
				throw new Error("workflow_image_conflict");
			await assertOriginalCleanup(this.deps, existing);
			if (existing.page || existing.completed)
				throw new Error("workflow_image_cleanup_already_started");
			await assertActiveCleanup(this.deps, existing);
			return;
		}
		// A historical marker cannot be upgraded by a retry or late callback.
		if (marker && refs.length)
			throw new Error("workflow_image_authority_missing");
		if (!refs.length) {
			await this.deps.storage.put(`wfimages:${runId}`, {
				hasImages: false,
				workflowInstanceId,
				refs,
			});
			return;
		}
		const authority = await this.deps.admitCleanup(input);
		validateCleanupAuthority(authority);
		if (authority.runId === runId)
			throw new Error("workflow_image_authority_invalid");
		await this.deps.assertCleanupOriginal(authority, input);
		await this.deps.assertCleanupActive(authority, input);
		await this.deps.storage.transaction(async (storage) => {
			if (await storage.get(key)) throw new Error("workflow_image_conflict");
			await storage.put(key, { ...input, authority, dispatchRequested: false });
			await storage.put(`wfimages:${runId}`, {
				hasImages: true,
				workflowInstanceId,
				refs,
			});
		});
	}

	/** Upload guard reads the persisted original obligation after every await. */
	async assertUploadReady(runId: string): Promise<() => void> {
		const row = await this.deps.storage.get<WorkflowImageCleanupObligation>(
			`${WORKFLOW_IMAGE_CLEANUP_PREFIX}${runId}`,
		);
		if (!row) throw new Error("workflow_image_authority_missing");
		await assertOriginalCleanup(this.deps, row);
		if (row.page || row.completed)
			throw new Error("workflow_image_cleanup_already_started");
		return assertActiveCleanup(this.deps, row);
	}

	/** Must commit before the SDK create call, including ambiguous provider failures. */
	async beforeDispatch(
		runId: string,
		workflowInstanceId: string,
	): Promise<void> {
		await this.deps.storage.transaction(async (storage) => {
			const key = `${WORKFLOW_IMAGE_CLEANUP_PREFIX}${runId}`;
			const row = await storage.get<WorkflowImageCleanupObligation>(key);
			if (!row) {
				const marker = await storage.get<WorkflowImageMarker>(
					`wfimages:${runId}`,
				);
				if (marker?.hasImages)
					throw new Error("workflow_image_obligation_missing");
				return;
			}
			await assertOriginalCleanup(this.deps, row);
			await assertActiveCleanup(this.deps, row);
			if (row.workflowInstanceId !== workflowInstanceId)
				throw new Error("workflow_image_conflict");
			await storage.put(key, { ...row, dispatchRequested: true });
		});
	}

	/** Terminal callbacks upgrade the existing obligation; cleanup never blocks settlement. */
	async terminal(input: {
		runId: string;
		workflowInstanceId: string;
		intent: ImageCleanupIntent;
		attempt?: number;
	}): Promise<ImageCleanupResult> {
		try {
			const authorized = await this.deps.storage.transaction(
				async (storage) => {
					const marker = await storage.get<WorkflowImageMarker>(
						`wfimages:${input.runId}`,
					);
					if (
						marker?.hasImages !== true ||
						marker.workflowInstanceId !== input.workflowInstanceId
					)
						return false;
					const key = `${WORKFLOW_IMAGE_CLEANUP_PREFIX}${input.runId}`;
					const row = await storage.get<WorkflowImageCleanupObligation>(key);
					if (!row) throw new Error("workflow_image_authority_missing");
					await assertOriginalCleanup(this.deps, row);
					if (row.workflowInstanceId !== input.workflowInstanceId)
						throw new Error("workflow_image_conflict");
					await storage.put(key, { ...row, terminalIntent: input.intent });
					return true;
				},
			);
			if (!authorized) return "absent";
			const result = await this.attempt(input.runId);
			if (
				(result === "retained" || result === "failed") &&
				(input.attempt ?? 0) < 10 &&
				this.deps.scheduleRetry
			) {
				try {
					const row =
						await this.deps.storage.get<WorkflowImageCleanupObligation>(
							`${WORKFLOW_IMAGE_CLEANUP_PREFIX}${input.runId}`,
						);
					if (!row || row.page?.stage === "issued" || row.completed)
						return result;
					await assertActiveCleanup(this.deps, row);
					await this.deps.scheduleRetry({
						...input,
						attempt: (input.attempt ?? 0) + 1,
					});
				} catch (error) {
					logCleanupFailure(input.runId, error);
				}
			}
			return result;
		} catch (error) {
			logCleanupFailure(input.runId, error);
			return "failed";
		}
	}

	/** Active original writers and retained native/Computer contexts fence every deletion. */
	async attempt(runId: string): Promise<ImageCleanupResult> {
		if (this.writers.has(runId)) return "retained";
		return this.withRun(runId, () => sweepWorkflowImages(this.deps, runId));
	}

	redrive() {
		return redriveWorkflowImageCleanup(this.deps.storage, (runId) =>
			this.attempt(runId),
		);
	}
}
