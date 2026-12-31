import { hashArguments } from "@tedix/agent-governance/hash";
import type { TenantDataPort } from "./data-port-tenant";
import {
	decidedDocument,
	decidedWords,
	suggestedBy,
} from "./document-suggestions";
import type { ActorKind, WorkspaceScope } from "./env";
import type {
	StagedChanges,
	StagedOutputState,
	StagedRow,
} from "./staged-change-store";
import type { ApprovalRow } from "./workspace-chat-rows";

/** Nothing is open: people settled it all in the document. */
const decidedInDocument = (staged: StagedRow) =>
	decidedWords((JSON.parse(staged.state) as StagedOutputState).decided) ||
	"Every suggestion was accepted or refused there.";

/** What accepting a staged change runs, or why it runs nothing. */
export type StagedReady =
	| { args: unknown[]; argsHash: string }
	| { error: string }
	/** Nothing is left to apply. */
	| { settled: string };

export interface WorkspaceStagedReadyHost {
	readonly staged: Pick<StagedChanges, "get">;
	tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
	): Pick<TenantDataPort, "getOutput">;
}

export function createWorkspaceStagedReady(host: WorkspaceStagedReadyHost) {
	/**
	 * What accepting a staged change runs, or why it cannot run. A file must
	 * still be at the revision the change was staged on: one that moved is
	 * stale and is not force-applied. Suggestions follow the document they stand
	 * in, so accepting them takes the document as it is now. A change that builds on another waits
	 * for that one; a Work call on a staged Work Item names the filed item.
	 */
	return async function stagedReady(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		staged: StagedRow,
	): Promise<StagedReady | { wait: string }> {
		const args = JSON.parse(approval.args) as unknown[];
		if (staged.kind === "output" && !staged.creates) {
			const real = await host
				.tenantDataPort(scope, approval.actor_kind)
				.getOutput(staged.target_id)
				.catch(() => null);
			if (!real)
				return {
					error: `Not applied: “${staged.title}” can no longer be found.`,
				};
			const by = suggestedBy(staged);
			if (by) {
				const { content } = await decidedDocument(
					{ getOutput: async () => real },
					staged.target_id,
					by,
					true,
				);
				if (!content) return { settled: decidedInDocument(staged) };
				const accepting = [
					{
						outputId: staged.target_id,
						content,
						expectedRevision: real.revision,
					},
				];
				return { args: accepting, argsHash: await hashArguments(accepting) };
			}
			if (real.revision !== staged.base_revision)
				return {
					error: `Stale, not applied: the file changed since this was staged (staged on revision ${staged.base_revision}, now revision ${real.revision}). Ask the agent to stage it again on the current file.`,
				};
		}
		if (staged.depends_on) {
			const base = host.staged.get(staged.depends_on);
			if (base?.status === "pending")
				return {
					wait: `Accept “${base.title}” first: this change builds on it.`,
				};
			if (!base?.result_id)
				return {
					error:
						"Not applied: it builds on a staged change that was rejected or did not apply.",
				};
			const resolved = [
				{ ...(args[0] as Record<string, unknown>), workItemId: base.result_id },
			];
			return { args: resolved, argsHash: await hashArguments(resolved) };
		}
		return { args, argsHash: approval.args_hash };
	};
}
