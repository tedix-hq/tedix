import { createCommitResolver } from "@tedix/db/queries/git-commit-aliases";
import {
	listRepositoryPushObservations,
	type RepositoryPushRecord,
} from "@tedix/db/queries/repository-push-observations";
import type { BaseContext } from "../rpc/orpc";

const PUSH_ANCESTRY_LOOKBACK_MS = 30 * 86_400_000;
const PUSH_ANCESTRY_PAGE = 100;

/**
 * Containment from the observer's own push records when GitHub cannot answer.
 * Every recorded push in the lookback window loads before the walk, so which
 * record answers for a commit never depends on delivery order or page
 * boundaries: an exact head always beats a push that only carries the commit,
 * and the oldest record wins a tie, as it did when each hop was its own query.
 * The walk follows each push's recorded parent head (`beforeSha`) back from the
 * deployed commit. A push lists its commits newest first, so within one push
 * only the commits at or after the deployed one are its ancestors. The walk
 * stops only at a missing record or the lookback; commits it does not reach
 * stay parked, and every stored SHA of a reached commit is released.
 */
export async function pushRecordedAncestors(
	context: BaseContext,
	orgId: string,
	projectId: string,
	deployed: string,
	commits: string[],
) {
	const resolver = createCommitResolver(context.db);
	await resolver.resolveMany([deployed, ...commits]);
	const since = new Date(Date.now() - PUSH_ANCESTRY_LOOKBACK_MS).toISOString();
	const byHead = new Map<string, RepositoryPushRecord>();
	const byCommit = new Map<string, RepositoryPushRecord>();
	let before: { createdAt: string; id: string } | undefined;
	for (;;) {
		const page = await listRepositoryPushObservations(context.db, {
			orgId,
			projectId,
			since,
			before,
			limit: PUSH_ANCESTRY_PAGE,
		});
		// Pages run newest first, so the oldest record for a commit is set last.
		for (const row of page) {
			byHead.set(row.sha, row);
			for (const commit of row.commitShas) byCommit.set(commit, row);
		}
		const last = page.at(-1);
		if (!last || page.length < PUSH_ANCESTRY_PAGE) break;
		before = { createdAt: last.createdAt, id: last.id };
	}
	const pushAt = (sha: string) => byHead.get(sha) ?? byCommit.get(sha);
	// Old and rewritten SHAs of one commit can each hold their own blocker.
	const wanted = new Map<string, string[]>();
	for (const commit of commits) {
		const canonical = await resolver.canonicalCommit(commit);
		if (pushAt(canonical))
			wanted.set(canonical, [...(wanted.get(canonical) ?? []), commit]);
	}
	const contained: string[] = [];
	const visited = new Set<string>();
	let cursor: string | null = await resolver.canonicalCommit(deployed);
	while (cursor && wanted.size && !visited.has(cursor)) {
		const at: string = cursor;
		visited.add(at);
		const push = pushAt(at);
		const index = push ? Math.max(push.commitShas.indexOf(at), 0) : 0;
		const ancestors = push ? [at, ...push.commitShas.slice(index)] : [at];
		for (const sha of ancestors) {
			contained.push(...(wanted.get(sha) ?? []));
			wanted.delete(sha);
		}
		cursor = push?.beforeSha ?? null;
	}
	return contained;
}
