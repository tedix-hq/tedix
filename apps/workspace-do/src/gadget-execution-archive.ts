import { listOsGadgetExecutions } from "@tedix/db/queries/os-workspaces/executions";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { WorkspaceScope } from "./env";

export function gadgetExecutionOutputKey(
	scope: WorkspaceScope,
	executionId: string,
	sha256: string,
) {
	return `workspace-gadget-execution-outputs/v1/${encodeURIComponent(scope.organizationId)}/${encodeURIComponent(scope.workspaceId)}/${encodeURIComponent(executionId)}/${sha256}.json`;
}

export async function readGadgetExecutionBody(
	bucket: R2Bucket,
	scope: WorkspaceScope,
	executionId: string,
	sha256: string,
) {
	if (!/^[a-f0-9]{64}$/.test(sha256))
		throw new Error("Invalid workspace output digest");
	// Keep the original workspace address, even after deletion or recovery.
	const stored = await bucket.get(
		gadgetExecutionOutputKey(scope, executionId, sha256),
	);
	if (!stored) throw new Error("Workspace execution output not found");
	const output = await stored.text();
	if ((await sha256Hex(output)) !== sha256)
		throw new Error("Workspace execution output verification failed");
	return output;
}

export async function copyGadgetExecutionBody(
	bucket: R2Bucket,
	scope: WorkspaceScope,
	executionId: string,
	output: string,
) {
	const body = new TextEncoder().encode(output);
	const sha256 = await sha256Hex(body);
	await bucket.put(gadgetExecutionOutputKey(scope, executionId, sha256), body, {
		onlyIf: { etagDoesNotMatch: "*" },
		sha256,
		httpMetadata: { contentType: "application/json" },
	});
	if (
		(await readGadgetExecutionBody(bucket, scope, executionId, sha256)) !==
		output
	) {
		throw new Error("Workspace execution output verification failed");
	}
	return { sha256, bytes: body.byteLength };
}

export async function archiveDetachedGadgetExecutionOutput(
	bucket: R2Bucket,
	scope: WorkspaceScope,
	executionId: string,
	output: string | null,
	sha256: string,
) {
	if (output === null) {
		await readGadgetExecutionBody(bucket, scope, executionId, sha256);
	} else if (
		(await copyGadgetExecutionBody(bucket, scope, executionId, output))
			.sha256 !== sha256
	) {
		throw new Error("Workspace execution output digest changed");
	}
	return sha256;
}

export const gadgetExecutionReceiptPrefix = "gadget-execution-receipt:";

export async function checkGadgetExecutionReceiptPilot(input: {
	storage: DurableObjectStorage;
	db: DbQueryClient;
	bucket: R2Bucket;
	scope: WorkspaceScope;
	gadgetId: string;
	executionId: string;
	environment: string;
	phase: "copy" | "verify";
}) {
	const { storage, db, bucket, scope, gadgetId, executionId } = input;
	const loadPage = () =>
		listOsGadgetExecutions(
			db,
			{ ...scope, gadgetId },
			{
				includeTraces: false,
				limit: 3,
			},
		);
	const page = await loadPage();
	// Match the list operation's two visible rows and its lookahead row.
	const position = page.slice(0, 2).findIndex((row) => row.id === executionId);
	const source = page[position];
	if (
		page.length !== 3 ||
		page.some((row) => row.workspaceId !== scope.workspaceId) ||
		!source ||
		source.status !== "completed" ||
		!source.completedAt ||
		source.runtimeEnvironment !== input.environment ||
		source.runId !== null ||
		source.workflowInstanceId !== null ||
		source.approvalRequestId !== null ||
		source.input !== null ||
		source.output !== null ||
		source.bodyR2Key !== null ||
		!source.workspaceOutputSha256
	) {
		throw new Error("Execution is outside the settled receipt pilot");
	}
	const key = `${gadgetExecutionReceiptPrefix}${executionId}`;
	const read = (requested: WorkspaceScope) => {
		const row = storage.kv.get<OsGadgetExecutionRow>(key);
		return row?.organizationId === requested.organizationId &&
			row.workspaceId === requested.workspaceId
			? row
			: undefined;
	};
	const snapshot = JSON.stringify(source);
	const output = await readGadgetExecutionBody(
		bucket,
		scope,
		executionId,
		source.workspaceOutputSha256,
	);
	if (JSON.stringify(await loadPage()) !== JSON.stringify(page)) {
		throw new Error("Receipt page changed during the pilot");
	}
	if (input.phase === "copy" && !storage.kv.get(key))
		storage.kv.put(key, source);
	const archived = read(scope);
	if (
		!archived ||
		JSON.stringify(archived) !== snapshot ||
		read({
			...scope,
			workspaceId: crypto.randomUUID(),
		})
	) {
		throw new Error(
			"Archived execution receipt did not match its workspace source",
		);
	}
	const archivedPage = page.with(position, archived);
	return {
		executionId,
		receiptSha256: await sha256Hex(snapshot),
		outputSha256: await sha256Hex(output),
		pageSha256: await sha256Hex(
			JSON.stringify(archivedPage.map((row) => row.id)),
		),
		pagePosition: position + 1,
	};
}
