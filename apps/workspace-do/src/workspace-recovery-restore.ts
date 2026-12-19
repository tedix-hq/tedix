import {
	getOsWorkspace,
	updateOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import {
	afterRecoveryPointMarker,
	eventsReplayedMarker,
	markerKey,
	type BackedUpBody,
	type WorkspaceRecoveryContext,
	type WorkspaceRecoveryReceipt,
} from "./workspace-recovery-record";

export async function restoreWorkspaceRecovery(
	{ input, shared, bucket, backupKey }: WorkspaceRecoveryContext,
	prior: WorkspaceRecoveryReceipt,
	backup: BackedUpBody[],
): Promise<WorkspaceRecoveryReceipt | null> {
	const { ctx, scope } = input;
	const current = await ctx.storage.get(markerKey);
	if (current === scope.workspaceId || current === eventsReplayedMarker)
		return null;
	if (current !== afterRecoveryPointMarker)
		throw new Error("Workspace recovery fixture diverged");
	const directory = await getOsWorkspace(shared, scope);
	if (
		directory?.ownerUserId !== prior.ownerId ||
		directory.createdById !== input.agentId
	) {
		throw new Error("Workspace recovery directory diverged");
	}
	await updateOsWorkspace(shared, scope, { status: "archived" });
	// Only delete bodies with content unique to this reserved fixture.
	await bucket.delete(prior.bodyKeys);
	for (const { key, sha256 } of backup) {
		const copy = await bucket.get(backupKey(key));
		if (!copy) throw new Error("Workspace recovery backup is missing a body");
		// R2 rejects the write unless the backup bytes match their digest.
		await bucket.put(key, await copy.arrayBuffer(), { sha256 });
	}
	await ctx.storage.onNextSessionRestoreBookmark(prior.bookmark);
	return { ...prior, state: "restarting" };
}
