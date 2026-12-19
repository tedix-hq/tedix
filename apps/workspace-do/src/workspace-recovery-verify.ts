import { getOsOutput } from "@tedix/db/queries/durable-sqlite/os-outputs";
import { getOsOutputRevision } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import { getOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import {
	getOsWorkspace,
	updateOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { readOutputBody, type OutputBodyBucket } from "./data-port-outputs";
import { restoreGadgetPilot } from "./gadget-definition-pilot";
import {
	catchUpRecoveryEvents,
	eventWitness,
	requireEventParity,
} from "./workspace-recovery-events";
import {
	eventsReplayedMarker,
	markerKey,
	type WorkspaceRecoveryContext,
	type WorkspaceRecoveryReceipt,
} from "./workspace-recovery-record";

export async function verifyWorkspaceRecovery(
	context: WorkspaceRecoveryContext,
	prior: WorkspaceRecoveryReceipt,
): Promise<WorkspaceRecoveryReceipt> {
	const { input, shared, bucket } = context;
	const { ctx, db, scope } = input;
	const marker = await ctx.storage.get(markerKey);
	if (marker !== scope.workspaceId && marker !== eventsReplayedMarker)
		throw new Error("Workspace storage restore has not been observed");
	// A fresh view skips the in-memory sheet cache, so every body comes from R2.
	const restoredBodies: OutputBodyBucket = {
		get: (key) => bucket.get(key),
		put: () => {
			throw new Error("Workspace recovery verify must not write bodies");
		},
	};
	for (const output of prior.outputs) {
		const row = await getOsOutput(db, { ...scope, outputId: output.id });
		const revision = await getOsOutputRevision(db, {
			organizationId: scope.organizationId,
			revisionId: output.revisionId,
		});
		if (
			row?.title !== scope.workspaceId ||
			row.currentRevisionId !== output.revisionId ||
			!revision
		) {
			throw new Error("Workspace document or sheet metadata did not restore");
		}
		if (
			revision.bodyR2Key !== output.bodyKey ||
			(await sha256Hex(await readOutputBody(restoredBodies, revision))) !==
				output.expectedSha256
		) {
			throw new Error("Workspace document or sheet body did not restore");
		}
	}
	const directory = await getOsWorkspace(shared, scope);
	if (
		!directory ||
		directory.visibility !== "private" ||
		directory.ownerUserId !== prior.ownerId ||
		directory.createdById !== input.agentId
	) {
		throw new Error("Workspace recovery directory diverged");
	}
	if (prior.gadgetId) {
		await restoreGadgetPilot(
			shared,
			ctx.storage,
			bucket,
			scope,
			prior.gadgetId,
		);
	}
	const restored =
		directory.status === "archived"
			? await updateOsWorkspace(shared, scope, { status: "active" })
			: directory;
	if (
		!restored ||
		(await loadWorkspaceAccess(shared, restored, prior.ownerId)).role !==
			"build" ||
		(await loadWorkspaceAccess(shared, restored, prior.revokedId)).role !== null
	) {
		throw new Error("Workspace directory access did not recover");
	}
	const execution = await getOsGadgetExecution(shared, {
		...scope,
		executionId: prior.executionId,
	});
	if (
		execution?.workspaceId !== scope.workspaceId ||
		execution.workspaceOutputSha256 !== prior.executionSha256 ||
		(await input.readExecution(prior.executionId, prior.executionSha256)) !==
			JSON.stringify({ witness: scope.workspaceId })
	) {
		throw new Error("Workspace execution archive did not recover");
	}
	if (prior.eventPilot) {
		const { checkpoint, replay } = prior.eventPilot;
		const restored = await eventWitness(input.readChangeHints(scope));
		if (marker === scope.workspaceId) {
			requireEventParity(restored, checkpoint);
			await catchUpRecoveryEvents(context, checkpoint.head, replay);
		} else {
			requireEventParity(restored, replay);
		}
	}
	if (prior.receiptPilot) {
		const { gadgetId, ...expected } = prior.receiptPilot;
		const actual = await input.pilotExecutionReceipt(
			"verify",
			gadgetId,
			prior.executionId,
		);
		if (JSON.stringify(actual) !== JSON.stringify(expected))
			throw new Error(
				"Execution receipt, output or page position did not restore",
			);
	}
	if (prior.statePilot) {
		const { gadgetId, ...expected } = prior.statePilot;
		const actual = await input.pilotGadgetState("verify", gadgetId);
		if (JSON.stringify(actual) !== JSON.stringify(expected))
			throw new Error("Gadget state, history or epoch fence did not restore");
	}
	return { ...prior, state: "verified" };
}
