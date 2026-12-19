import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readDurableObjectJurisdiction } from "@tedix/worker-kit/durable-objects";
import { prepareWorkspaceRecovery } from "./workspace-recovery-prepare";
import {
	afterRecoveryPointMarker,
	markerKey,
	type WorkspaceRecoveryContext,
	type WorkspaceRecoveryInput,
	type WorkspaceRecoveryReceipt,
} from "./workspace-recovery-record";
import { restoreWorkspaceRecovery } from "./workspace-recovery-restore";
import { verifyWorkspaceRecovery } from "./workspace-recovery-verify";

export async function runWorkspaceRecoveryDrill(input: WorkspaceRecoveryInput) {
	const { ctx, env, scope, phase, restart } = input;
	const shared = coreQueryDb(env);
	if (readDurableObjectJurisdiction(env) !== "eu") {
		throw new Error("Workspace recovery requires a reserved EU fixture");
	}
	const bucket = env.R2_BUCKET;
	const drillPrefix = `workspace-recovery-drill/v1/${encodeURIComponent(scope.organizationId)}/${encodeURIComponent(scope.workspaceId)}`;
	const receiptKey = `${drillPrefix}/receipt.json`;
	const context: WorkspaceRecoveryContext = {
		input,
		shared,
		bucket,
		backupKey: (key) => `${drillPrefix}/backup/${key}`,
	};
	const object = await bucket.get(receiptKey);
	const prior = object
		? await object.json<WorkspaceRecoveryReceipt | { state: "preparing" }>()
		: null;

	if (phase === "prepare") {
		if (prior?.state === "preparing")
			throw new Error("Use a fresh drill ID after interrupted preparation");
		if (prior) return recoveryResult(prior);
		const reserved = await bucket.put(
			receiptKey,
			JSON.stringify({ state: "preparing" }),
			{ onlyIf: { etagDoesNotMatch: "*" } },
		);
		if (!reserved)
			throw new Error("Workspace recovery fixture is already reserved");
		const prepared = await prepareWorkspaceRecovery(context);
		await bucket.put(receiptKey, JSON.stringify(prepared));
		return recoveryResult(prepared);
	}

	if (!prior || prior.state === "preparing")
		throw new Error("Workspace recovery checkpoint is unavailable");
	if (prior.state === "verified") return recoveryResult(prior);
	if (!prior.backup)
		throw new Error("Use a fresh drill ID; this fixture has no body backup");

	if (phase === "restart") {
		if (
			prior.state === "restarting" &&
			(await ctx.storage.get(markerKey)) === afterRecoveryPointMarker
		)
			restart();
		return recoveryResult(prior);
	}

	const next =
		phase === "restore"
			? await restoreWorkspaceRecovery(context, prior, prior.backup)
			: await verifyWorkspaceRecovery(context, prior);
	if (!next) return recoveryResult(prior);
	await bucket.put(receiptKey, JSON.stringify(next));
	return recoveryResult(next);
}

function recoveryResult(receipt: WorkspaceRecoveryReceipt) {
	const { state, capturedAt, eventPilot, receiptPilot, statePilot } = receipt;
	return { state, capturedAt, eventPilot, receiptPilot, statePilot };
}
