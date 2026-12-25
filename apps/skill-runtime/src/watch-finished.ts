import type { DbClient } from "@tedix/db/client";
import { skillRuntimeDb } from "./db";
import { logRuntimeFailure } from "./control-log";

/** Slug of the platform flow.watch skill (apps/api flow-watch-skill.ts). */
const WATCH_SKILL_SLUG = "tedix-flow-watch";
const NOTIFY_TIMEOUT_MS = 2_000;

type WatchFinishedEnv = { MCP_SERVICE?: Fetcher };

type SnapshotLoader = (
	db: DbClient,
	runId: string,
) => Promise<{ skillSlug: string | null; orgId: string } | null>;

let notifierEnv: WatchFinishedEnv | null = null;
let loadSnapshot: SnapshotLoader | null = null;

/**
 * Remember this isolate's bindings so the single terminal choke point
 * (`reconcileSkillRun`, which only receives a database) can report a finished
 * watch. Bindings are identical across requests in an isolate.
 */
export function bindWatchFinishedNotifier(
	env: WatchFinishedEnv,
	load: SnapshotLoader,
): void {
	notifierEnv = env;
	loadSnapshot = load;
}

/**
 * Tell the MCP Worker a flow.watch run reached a terminal state so it can
 * publish `notifications/tasks`. Best effort: the run result stays readable
 * through flow.status whether or not this lands.
 */
export async function notifyWatchFinished(
	runId: string,
	outcome: { status: string; output?: unknown; error?: string | null },
): Promise<void> {
	const env = notifierEnv;
	if (!env?.MCP_SERVICE || !loadSnapshot) return;
	try {
		const snapshot = await loadSnapshot(skillRuntimeDb(), runId);
		if (snapshot?.skillSlug !== WATCH_SKILL_SLUG) return;
		const response = await env.MCP_SERVICE.fetch(
			"https://mcp/__internal/flow-watch/finished",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					organizationId: snapshot.orgId,
					runId,
					status: outcome.status,
					output: outcome.output ?? null,
					error: outcome.error ?? null,
				}),
				signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
			},
		);
		await response.body?.cancel();
	} catch (error) {
		logRuntimeFailure("flow_watch.finished_notify.failed", error, runId);
	}
}
