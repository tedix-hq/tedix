import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	assertActiveCleanup,
	assertOriginalCleanup,
	cleanupInput,
	validateCleanupRefs,
	WORKFLOW_IMAGE_CLEANUP_PREFIX,
	type ImageCleanupResult,
	type WorkflowImageCleanupDependencies,
	type WorkflowImageCleanupObligation,
	type WorkflowImageMarker,
} from "./workflow-image-cleanup-authority";
import { cleanupWorkflowImages } from "./workflow-image-handoff";

const CURSOR_KEY = "workflow-image-cleanup-cursor";
const SCAN_LIMIT = 16;

/** Called under the per-run writer queue shared with upload and dispatch. */
export async function sweepWorkflowImages(
	deps: WorkflowImageCleanupDependencies,
	runId: string,
): Promise<ImageCleanupResult> {
	try {
		const key = `${WORKFLOW_IMAGE_CLEANUP_PREFIX}${runId}`;
		const loaded = await deps.storage.get<WorkflowImageCleanupObligation>(key);
		if (!loaded) return "absent";
		let row: WorkflowImageCleanupObligation = loaded;
		await assertOriginalCleanup(deps, row);
		if (row.page?.stage === "issued")
			throw new Error("workflow_image_delete_ack_unknown");
		if (row.page?.stage === "acknowledged" && !row.page.truncated) {
			await deps.completeCleanup(row.authority, cleanupInput(row), {
				keys: row.page.keys,
				cursor: row.page.cursor,
				nextCursor: row.page.nextCursor,
				truncated: row.page.truncated,
			});
			if (!row.completed)
				await deps.storage.put(key, { ...row, completed: true });
			return "cleaned";
		}
		await assertActiveCleanup(deps, row);
		const marker = await deps.storage.get<WorkflowImageMarker>(
			`wfimages:${runId}`,
		);
		if (
			row.tediId !== deps.owner().tediId ||
			row.runId !== runId ||
			typeof row.dispatchRequested !== "boolean" ||
			(marker?.refs !== undefined &&
				JSON.stringify(marker.refs) !== JSON.stringify(row.refs)) ||
			marker?.hasImages !== true ||
			marker.workflowInstanceId !== row.workflowInstanceId
		)
			throw new Error("workflow_image_owner_invalid");
		validateCleanupRefs(row.tediId, row.runId, row.refs ?? []);
		if (await deps.storage.get(`wfctx:${row.workflowInstanceId}`))
			return "retained";
		let status: string;
		try {
			status = await deps.nativeStatus(row.workflowInstanceId);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!error.message.includes("(instance.not_found)")
			)
				throw error;
			status = "not_found";
		}
		const missingBeforeDispatch =
			status === "not_found" && !row.dispatchRequested;
		const missingCanceled =
			status === "not_found" &&
			row.terminalIntent === "cancelled" &&
			(await deps.canceled(runId));
		if (
			!["complete", "errored", "terminated"].includes(status) &&
			!missingBeforeDispatch &&
			!missingCanceled
		)
			return "retained";
		const bucket = deps.bucket();
		if (!bucket) throw new Error("workflow_image_bucket_missing");
		await cleanupWorkflowImages(bucket, row.tediId, runId, {
			cursor: row.page?.nextCursor ?? null,
			allowedKeys: [
				...row.refs.map((ref) => ref.key),
				`__runtime/workflow-images/${encodeURIComponent(row.tediId)}/${encodeURIComponent(row.runId)}/manifest.json`,
			],
			assertReady: () => assertActiveCleanup(deps, row),
			issued: async (page) => {
				row = { ...row, page: { ...page, stage: "issued" } };
				await deps.storage.put(key, row);
			},
			acknowledged: async (page) => {
				row = { ...row, page: { ...page, stage: "acknowledged" } };
				await deps.storage.put(key, row);
				if (!page.truncated) {
					await deps.completeCleanup(row.authority, cleanupInput(row), page);
					row = { ...row, completed: true };
					await deps.storage.put(key, row);
				}
			},
		});
		return "cleaned";
	} catch (error) {
		logCleanupFailure(runId, error);
		return "failed";
	}
}

/** One bounded rotating pass on an existing canonical maintenance wake; no new timer. */
export async function redriveWorkflowImageCleanup(
	storage: WorkflowImageCleanupDependencies["storage"],
	attempt: (runId: string) => Promise<ImageCleanupResult>,
): Promise<{ examined: number; cleaned: number; failed: number }> {
	const report = { examined: 0, cleaned: 0, failed: 0 };
	try {
		let cursor = await storage.get<string>(CURSOR_KEY);
		let rows = await storage.list<WorkflowImageCleanupObligation>({
			prefix: WORKFLOW_IMAGE_CLEANUP_PREFIX,
			limit: SCAN_LIMIT,
			...(cursor ? { startAfter: cursor } : {}),
		});
		if (!rows.size && cursor) {
			cursor = undefined;
			rows = await storage.list({
				prefix: WORKFLOW_IMAGE_CLEANUP_PREFIX,
				limit: SCAN_LIMIT,
			});
		}
		for (const [key, row] of rows) {
			report.examined++;
			const result =
				key === `${WORKFLOW_IMAGE_CLEANUP_PREFIX}${row?.runId}`
					? await attempt(row.runId)
					: "failed";
			if (result === "cleaned") report.cleaned++;
			if (result === "failed") report.failed++;
			cursor = key;
		}
		if (rows.size === SCAN_LIMIT && cursor)
			await storage.put(CURSOR_KEY, cursor);
		else await storage.delete(CURSOR_KEY);
	} catch (error) {
		logCleanupFailure("maintenance", error);
		report.failed++;
	}
	return report;
}

export function logCleanupFailure(runId: string, error: unknown): void {
	console.error({
		event: "tedi.runtime.workflow_image_cleanup_failed",
		runId,
		exception: exceptionTopology(error),
	});
}
