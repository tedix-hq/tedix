import type { confirmOsWorkspaceFile as confirmFile } from "@tedix/db/queries/os-workspaces/files";
import {
	instantiateOsBlueprint as instantiateBlueprint,
	prepareOsBlueprintWorkspace,
} from "@tedix/db/queries/os-workspaces/instantiate";
import { env } from "cloudflare:workers";
import { getOsBlueprint } from "@tedix/db/queries/os-workspaces/blueprints";
import {
	createInitializedWorkspace,
	initializeWorkspaceDocumentOwner,
	workspaceDocumentRuntime,
} from "./workspace-document-owner";
import { deleteWorkspaceWithDocuments } from "./workspace-document-delete";
import {
	INLINE_BODY_OFFLOADED,
	storeRevisionBody,
	type OutputStorageBucket,
} from "./workspace-output-revision-bodies";
import * as outputs from "./workspace-output-storage-writes";
import { confirmWorkspaceFileResource } from "./workspace-resource-storage";

export async function confirmOsWorkspaceFile(
	db: Parameters<typeof confirmFile>[0],
	params: Parameters<typeof confirmFile>[1],
	bucket: OutputStorageBucket = env.R2_BUCKET,
) {
	const { output, revision, resource } = params;
	if (output || revision) {
		if (
			!output ||
			!revision ||
			output.organizationId !== revision.organizationId ||
			output.id !== revision.outputId ||
			(resource &&
				(resource.organizationId !== output.organizationId ||
					resource.workspaceId !== output.workspaceId))
		)
			throw new Error("Output revision scope mismatch");
	}
	// The file preview reads the shared resource. Publish it before the
	// document so an interrupted confirmation cannot expose a broken preview.
	const saved = resource
		? await confirmWorkspaceFileResource(db, resource)
		: undefined;
	if (saved?.pendingProjection) return saved;
	if (output && revision) {
		const scope = outputs.requireWorkspaceOutputScope(output);
		const { body } = await storeRevisionBody(bucket, revision);
		await outputs.ensureOsOutput(db, scope, output, {
			...revision,
			...body,
			content: INLINE_BODY_OFFLOADED,
		});
	}
	if (saved) return saved;
	if (!output) throw new Error("confirmOsWorkspaceFile needs a row to write");
	return { resource: undefined, pendingProjection: undefined };
}

/** Object documents commit before shared provisioning and its replay receipt. */
export async function instantiateOsBlueprint(
	db: Parameters<typeof instantiateBlueprint>[0],
	params: Parameters<typeof instantiateBlueprint>[1] & {
		discardOnFailure?: boolean;
	},
	bucket: OutputStorageBucket = env.R2_BUCKET,
) {
	const documents = [
		...(params.outputs ?? []),
		...(params.provisioning?.outputs ?? []),
	];
	const revisions = [
		...(params.outputRevisions ?? []),
		...(params.provisioning?.outputRevisions ?? []),
	];
	const scope = {
		organizationId: params.workspace.organizationId,
		workspaceId: params.workspace.id,
	};
	const byId = new Map(revisions.map((revision) => [revision.id, revision]));
	const pairs = documents.map((output) => {
		const revision = output.currentRevisionId
			? byId.get(output.currentRevisionId)
			: undefined;
		if (
			!revision ||
			output.organizationId !== scope.organizationId ||
			output.workspaceId !== scope.workspaceId ||
			revision.organizationId !== scope.organizationId ||
			revision.outputId !== output.id
		)
			throw new Error("Output revision scope mismatch");
		return { output, revision };
	});
	if (
		pairs.length !== revisions.length ||
		byId.size !== revisions.length ||
		new Set(documents.map((output) => output.id)).size !== documents.length
	)
		throw new Error("Output revision scope mismatch");
	if (!pairs.length && !params.resources?.length)
		return createInitializedWorkspace(() => instantiateBlueprint(db, params));
	const workspace = await prepareOsBlueprintWorkspace(db, params.workspace);
	try {
		await initializeWorkspaceDocumentOwner(workspace);
		for (const resource of params.resources ?? [])
			await workspaceDocumentRuntime().outputQuery(scope, {
				op: "resources",
				query: { operation: "ensure", params: resource },
			});
		const stored = [];
		for (const { output, revision } of pairs)
			stored.push({
				output,
				revision: {
					...revision,
					...(await storeRevisionBody(bucket, revision)).body,
					content: INLINE_BODY_OFFLOADED,
				},
			});
		for (const { output, revision } of stored)
			await outputs.ensureOsOutput(db, scope, output, revision);
		// A failed object write must never leave a successful replay receipt.
		return await instantiateBlueprint(
			db,
			{
				...params,
				outputs: [],
				outputRevisions: [],
				provisioning: params.provisioning
					? { ...params.provisioning, outputs: [], outputRevisions: [] }
					: undefined,
			},
			workspace,
		);
	} catch (error) {
		// Requests with fresh IDs discard failed preparation; instance-key apply
		// retains it for retry at the same ID.
		const copy = params.blueprintCopy;
		if (
			(!copy && params.discardOnFailure) ||
			(copy &&
				!(await getOsBlueprint(db, {
					organizationId: scope.organizationId,
					blueprintId: copy.blueprint.id,
				})))
		)
			await deleteWorkspaceWithDocuments(db, workspace, env.SKILL_ARTIFACTS);
		throw error;
	}
}
