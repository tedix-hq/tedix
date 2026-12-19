import type {
	WorkflowImageBucket,
	WorkflowImageDeletePage,
	WorkflowImageRef,
} from "./workflow-image-handoff";

export const WORKFLOW_IMAGE_CLEANUP_PREFIX = "workflow-image-cleanup:";

export type ImageCleanupIntent = "terminal" | "cancelled";
export type ImageCleanupResult = "cleaned" | "retained" | "failed" | "absent";

export interface WorkflowImageMarker {
	hasImages: boolean;
	workflowInstanceId: string;
	refs?: WorkflowImageRef[];
}

export interface WorkflowImageCleanupInput {
	kind: "workflow_image_cleanup";
	tediId: string;
	orgId: string;
	runId: string;
	workflowInstanceId: string;
	sessionKey: string;
	refs: WorkflowImageRef[];
	intent: "uploaded_images";
}

export interface WorkflowImageCleanupAuthority {
	runId: string;
	generation: number;
	requestHash: string;
}

export interface WorkflowImageCleanupObligation extends WorkflowImageCleanupInput {
	authority: WorkflowImageCleanupAuthority;
	dispatchRequested: boolean;
	terminalIntent?: ImageCleanupIntent;
	page?: WorkflowImageDeletePage & { stage: "issued" | "acknowledged" };
	completed?: boolean;
}

export interface WorkflowImageCleanupDependencies {
	storage: Pick<
		DurableObjectStorage,
		"get" | "put" | "delete" | "list" | "transaction" | "kv"
	>;
	owner(): { tediId: string; orgId: string };
	admitCleanup(
		input: WorkflowImageCleanupInput,
	): Promise<WorkflowImageCleanupAuthority>;
	assertCleanupOriginal(
		authority: WorkflowImageCleanupAuthority,
		input: WorkflowImageCleanupInput,
	): Promise<void>;
	assertCleanupActive(
		authority: WorkflowImageCleanupAuthority,
		input: WorkflowImageCleanupInput,
	): Promise<() => void>;
	completeCleanup(
		authority: WorkflowImageCleanupAuthority,
		input: WorkflowImageCleanupInput,
		receipt: WorkflowImageDeletePage,
	): Promise<void>;
	bucket(): WorkflowImageBucket | undefined;
	nativeStatus(workflowInstanceId: string): Promise<string>;
	canceled(runId: string): Promise<boolean>;
	scheduleRetry?(input: {
		runId: string;
		workflowInstanceId: string;
		intent: ImageCleanupIntent;
		attempt: number;
	}): Promise<unknown>;
}

export function cleanupInput(
	row: WorkflowImageCleanupObligation,
): WorkflowImageCleanupInput {
	return {
		kind: row.kind,
		tediId: row.tediId,
		orgId: row.orgId,
		runId: row.runId,
		workflowInstanceId: row.workflowInstanceId,
		sessionKey: row.sessionKey,
		refs: row.refs,
		intent: row.intent,
	};
}

export function validateCleanupAuthority(
	value: WorkflowImageCleanupAuthority,
): void {
	if (
		!value ||
		!value.runId ||
		!Number.isSafeInteger(value.generation) ||
		value.generation < 1 ||
		!/^[a-f0-9]{64}$/.test(value.requestHash)
	)
		throw new Error("workflow_image_authority_missing");
}

export async function assertOriginalCleanup(
	deps: WorkflowImageCleanupDependencies,
	row: WorkflowImageCleanupObligation,
): Promise<void> {
	validateCleanupAuthority(row.authority);
	const owner = deps.owner();
	if (
		row.kind !== "workflow_image_cleanup" ||
		row.intent !== "uploaded_images" ||
		row.tediId !== owner.tediId ||
		row.orgId !== owner.orgId ||
		!row.sessionKey ||
		!row.workflowInstanceId
	)
		throw new Error("workflow_image_owner_invalid");
	validateCleanupRefs(row.tediId, row.runId, row.refs);
	await deps.assertCleanupOriginal(row.authority, cleanupInput(row));
}

export async function assertActiveCleanup(
	deps: WorkflowImageCleanupDependencies,
	row: WorkflowImageCleanupObligation,
): Promise<() => void> {
	const expected = JSON.stringify(row);
	const assertAccepted = await deps.assertCleanupActive(
		row.authority,
		cleanupInput(row),
	);
	return () => {
		if (typeof assertAccepted !== "function" || assertAccepted() !== undefined)
			throw new Error("workflow_image_sync_guard_invalid");
		if (
			JSON.stringify(
				deps.storage.kv.get(`${WORKFLOW_IMAGE_CLEANUP_PREFIX}${row.runId}`),
			) !== expected
		)
			throw new Error("workflow_image_journal_changed");
	};
}

export function validateCleanupRefs(
	tediId: string,
	runId: string,
	refs: WorkflowImageRef[],
): void {
	if (!tediId || !runId || !Array.isArray(refs) || refs.length > 4)
		throw new Error("workflow_image_owner_invalid");
	const prefix = `__runtime/workflow-images/${encodeURIComponent(tediId)}/${encodeURIComponent(runId)}/`;
	for (const ref of refs)
		if (
			!ref ||
			!/^[a-f0-9]{64}$/.test(ref.sha256) ||
			ref.key !== `${prefix}${ref.sha256}.json` ||
			typeof ref.mediaType !== "string" ||
			typeof ref.fileName !== "string" ||
			ref.fileName.length > 512
		)
			throw new Error("workflow_image_owner_invalid");
}
