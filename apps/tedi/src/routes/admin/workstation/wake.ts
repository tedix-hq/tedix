import { coreDb } from "@tedix/db/core-store/scope";
import { canonicalCommit } from "@tedix/db/queries/git-commit-aliases";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { Context } from "hono";
import { coreStoreReady } from "../../../core-store";
import { workstationEgressPolicySummary } from "../../../runtime/workstation-egress";
import type { AppEnv } from "../../../types";
import { WorkstationDispatchUnknownError } from "../../../workstation/computer-body";
import { WORKSTATION_DIR } from "../../../workstation/paths";
import {
	type RepoTreePreflight,
	ensureCleanRepoTreeForTurn,
} from "../../../workstation/repo-preflight";
import type { RepoSyncResult } from "../../../workstation/repo-sync";
import {
	readBootstrapReadiness,
	workstationStatusForReadiness,
} from "./bootstrap-readiness";
import { ACTIVE_WORKSTATION_BINDING, REPO_SYNC_OPTIONS } from "./constants";
import {
	persistentWorkstationEnvelope,
	markWorkstationBodyStatus,
} from "./envelope";
import { scheduleRepoSync, prepareWorkstationFastSafe } from "./prepare";
import { workstationCorrelationFromBody } from "./process-context";
import {
	parseJsonBody,
	workstationSessionSelectionForRequest,
} from "./process-runtime";
import {
	immutableLeasePreflight,
	restoreRecoveryCheckpoint,
} from "./recovery-checkpoint";
import {
	workstationPreparation,
	workstationErrorStatus,
	assertCheckoutAuthority,
	repoReady,
	stringBodyValue,
} from "./shared";
import type { WorkstationState, WorkstationSessionSelection } from "./types";

function isTransientWorkstationProvisioningError(error: unknown): boolean {
	const message =
		typeof error === "string"
			? error
			: error instanceof Error
				? error.message
				: String(error ?? "");
	return (
		message.startsWith("checkout preparation pending:") ||
		/durable object reset because its code was updated/i.test(message) ||
		/there is no container instance that can be provided to this durable object/i.test(
			message,
		)
	);
}

/**
 * The turn this workstation preparation belongs to. The clean-tree preflight is
 * keyed on it so the shared checkout is reset at most once per delegated coding
 * turn — a repeated `/wake` poll inside the same turn replays the recorded
 * outcome instead of resetting over work the turn has already produced.
 */
function workstationTreeTurnKey(
	body: Record<string, unknown> | null,
	session?: WorkstationSessionSelection,
): string | null {
	return (
		session?.leaseBundle?.workstationLease.attemptId ??
		stringBodyValue(body, "workItemId") ??
		stringBodyValue(body, "kernelRunId") ??
		stringBodyValue(body, "executionId") ??
		session?.leaseId ??
		stringBodyValue(body, "leaseId")
	);
}

function clearRepoPreflightAuthority(repoSync: RepoSyncResult): RepoSyncResult {
	if (!repoSync.configured || !repoSync.treePreflight) return repoSync;
	const { authoritySource: _authoritySource, ...persisted } =
		repoSync.treePreflight;
	return { ...repoSync, treePreflight: persisted };
}

/**
 * Run the runtime-owned clean-tree preflight for this turn and fold its outcome
 * (`clean` | `quarantined` | `refused`) into the repo-sync receipt the wake
 * response and the persisted lease metadata already carry. A `refused` outcome
 * blocks readiness: the delegated turn must not start from an unprovable tree.
 */
async function applyRepoTreePreflight(
	c: Context<AppEnv>,
	state: WorkstationState,
	body: Record<string, unknown> | null,
	session?: WorkstationSessionSelection,
): Promise<WorkstationState> {
	const repoSync = clearRepoPreflightAuthority(state.repoSync);
	const clearedState =
		repoSync === state.repoSync ? state : { ...state, repoSync };
	if (state.preparation === "shell") return clearedState;
	if (!repoSync.configured) return clearedState;
	const turnKey = workstationTreeTurnKey(body, session);
	if (!turnKey) return clearedState;
	const tediConfig = c.get("tediConfig");
	let preflight: RepoTreePreflight | null;
	try {
		const original = immutableLeasePreflight(
			session?.leaseBundle?.workstationLease,
		);
		const originalPreflight =
			original?.startSha && coreStoreReady(c.env)
				? {
						...original,
						startSha: await canonicalCommit(coreDb(c.env), original.startSha),
					}
				: original;
		preflight = await ensureCleanRepoTreeForTurn(c.get("sandbox"), tediConfig, {
			...REPO_SYNC_OPTIONS,
			turnKey,
			workItemId: stringBodyValue(body, "workItemId"),
			originalPreflight: originalPreflight ?? undefined,
			authorize: () => assertCheckoutAuthority(c),
		});
	} catch (err) {
		if (err instanceof WorkstationDispatchUnknownError) {
			const error = `checkout preparation pending: ${errorMessage(err)}`;
			return {
				...state,
				repoSync: {
					...repoSync,
					status: "syncing",
					executionId: err.executionId,
					executionState: "admitting",
					error,
				},
				setupError: error,
			};
		}
		preflight = {
			at: new Date().toISOString(),
			branch: repoSync.branch,
			outcome: "refused",
			reason: `clean-tree preflight failed: ${errorMessage(err)}`,
			turnKey,
			workdir: repoSync.workdir,
		};
	}
	if (!preflight) return clearedState;
	if (preflight.outcome !== "refused") {
		return {
			...clearedState,
			repoSync: { ...repoSync, treePreflight: preflight },
		};
	}
	const error =
		preflight.reason ??
		"the workstation checkout could not be verified clean; the turn must not start from this tree";
	return {
		...clearedState,
		repoSync: {
			...repoSync,
			error,
			status: "refused",
			treePreflight: preflight,
		},
		setupError: error,
	};
}

export async function wakeWorkstation(c: Context<AppEnv>) {
	const body = (await parseJsonBody(c)) ?? {};
	const tediConfig = c.get("tediConfig");
	let selectedSession: WorkstationSessionSelection | undefined;
	if (stringBodyValue(body, "leaseId")) {
		const selection = await workstationSessionSelectionForRequest(
			c,
			body,
			"shell",
		);
		if (!selection.ok) {
			return c.json(
				{ ok: false, error: selection.error },
				workstationErrorStatus(selection.status),
			);
		}
		selectedSession = selection.session;
	}
	let state = await prepareWorkstationFastSafe(
		c,
		workstationPreparation(selectedSession),
	);
	if (!state.setupError && state.repoSync.status === "syncing") {
		scheduleRepoSync(c);
	}
	// The clean-tree preflight runs before any checkpoint is restored: it is the
	// runtime's own gate on the shared checkout, and resetting after a restore
	// would destroy exactly the work the checkpoint brought back.
	if (!state.setupError && repoReady(state.repoSync)) {
		state = await applyRepoTreePreflight(c, state, body, selectedSession);
	}
	if (!state.setupError && repoReady(state.repoSync)) {
		const checkpoint = await restoreRecoveryCheckpoint(c, state.repoSync);
		if (checkpoint.status === "failed")
			state = {
				...state,
				setupError: `Computer recovery failed: ${checkpoint.error ?? "unknown error"}`,
			};
	}

	const bootstrap = await readBootstrapReadiness(
		c,
		state,
		body,
		selectedSession,
	);
	const transientProvisioningError = isTransientWorkstationProvisioningError(
		state.setupError,
	);
	const status = transientProvisioningError
		? "provisioning"
		: workstationStatusForReadiness(state, bootstrap);
	const envelope = await persistentWorkstationEnvelope(
		c,
		state,
		status,
		"shell",
		{
			bindRepositoryAuthority: true,
			executionId:
				typeof body.executionId === "string" ? body.executionId : null,
			...workstationCorrelationFromBody(body),
			readiness: bootstrap,
			session: selectedSession,
		},
	);
	await markWorkstationBodyStatus(c, status);

	return c.json({
		ok: transientProvisioningError || !state.setupError,
		ready: bootstrap.environmentReady,
		bootstrap,
		readiness: bootstrap.dimensions,
		bodyAdapter: ACTIVE_WORKSTATION_BINDING.bodyAdapter,
		egressPolicy: workstationEgressPolicySummary(tediConfig),
		runtimeKind: tediConfig.runtimeKind ?? "agent",
		sandboxKind: ACTIVE_WORKSTATION_BINDING.adapterKind,
		workstationRoot: WORKSTATION_DIR,
		slug: tediConfig.slug,
		tediId: tediConfig.id,
		credentials: state.credentials,
		repoSync: state.repoSync,
		setupError: state.setupError,
		transientProvisioningError,
		tools: state.tools,
		...envelope,
	});
}
