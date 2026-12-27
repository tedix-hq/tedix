import { errorMessage } from "@tedix/worker-kit/error-message";
import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import {
	type RepoSyncResult,
	readRepoSyncStatus,
} from "../../../workstation/repo-sync";
import { REPO_SYNC_OPTIONS } from "./constants";
import { repoSyncInFlight } from "./in-flight";
import { scheduleRepoSync } from "./prepare";
import {
	execInRuntimeBody,
	repoReady,
	repoWorkdir,
	shellSingleQuote,
} from "./shared";
import type { WorkstationState } from "./types";

type NativeCheckoutAdmission =
	| {
			ok: true;
			checkoutSha: string | null;
			containerPlacementId: string | null;
	  }
	| { ok: false; error: string };

// Keep the wait well inside the 120s workstation request transport window.
const REPO_SYNC_ADMISSION_WAIT_MS = 30_000;

/**
 * Wait for the in-flight repo sync, then re-read its status.
 * Return null when there is no pending sync or the wait runs out.
 */
async function waitForScheduledRepoSync(
	c: Context<AppEnv>,
): Promise<RepoSyncResult | null> {
	const inFlight = repoSyncInFlight.get(c.get("tediConfig").id);
	if (!inFlight) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const finished = await Promise.race([
		inFlight.then(() => true),
		new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), REPO_SYNC_ADMISSION_WAIT_MS);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
	if (!finished) return null;
	try {
		return await readRepoSyncStatus(
			c.get("sandbox"),
			c.get("tediConfig"),
			REPO_SYNC_OPTIONS,
		);
	} catch {
		return null;
	}
}

/**
 * Native Computer disk is disposable. Recheck the checkout before a repo-root
 * job launches so that a repo-sync observation from a previous container
 * generation cannot send the command to a stale working directory.
 */
export async function admitNativeCheckout(
	c: Context<AppEnv>,
	state: WorkstationState,
	cwd: string,
): Promise<NativeCheckoutAdmission> {
	const workdir = repoWorkdir(state.repoSync);
	if (!workdir || cwd !== workdir) {
		return {
			checkoutSha: null,
			containerPlacementId: state.containerPlacementId,
			ok: true,
		};
	}
	// This request's preparation already read the ready checkout, and the job
	// itself refuses to run if the commit differs from the admitted one.
	if (state.checkoutSha && repoReady(state.repoSync))
		return {
			checkoutSha: state.checkoutSha,
			containerPlacementId: null,
			ok: true,
		};
	if (!repoReady(state.repoSync)) {
		scheduleRepoSync(c);
		// Wait for the sync we just scheduled so repo-root callers do not have
		// to make a second request. Commands outside the repo return above.
		const settled = await waitForScheduledRepoSync(c);
		if (!settled || !repoReady(settled)) {
			return {
				error: "repo_not_ready: checkout sync is still in progress",
				ok: false,
			};
		}
	}
	const probe = await execInRuntimeBody(
		c,
		`test -d ${shellSingleQuote(cwd)} && test -e ${shellSingleQuote(`${cwd}/.git`)} && git -C ${shellSingleQuote(cwd)} rev-parse HEAD`,
		{ timeout: 15_000 },
	).catch((error) => ({
		exitCode: -1,
		stderr: errorMessage(error),
		stdout: "",
	}));
	if (
		probe.exitCode !== 0 ||
		("timedOut" in probe && probe.timedOut) ||
		!probe.stdout.trim()
	) {
		scheduleRepoSync(c);
		return {
			error: `repo_not_ready: native checkout disappeared before launch${probe.stderr ? ` (${probe.stderr.trim()})` : ""}`,
			ok: false,
		};
	}
	return {
		checkoutSha: probe.stdout.trim().split(/\s+/)[0] ?? null,
		containerPlacementId: null,
		ok: true,
	};
}
