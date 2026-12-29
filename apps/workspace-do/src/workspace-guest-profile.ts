import { withoutOwnerNotes } from "./chat-without-memory";
import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import {
	isWorkspaceGuestTediAllowed,
	workspaceGuestTediAccess,
} from "@tedix/db/queries/os-workspace-access/tedi";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { guestMayUseMemory } from "./guest-memory";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { TediGuestService } from "./tedi";
import { type GuestProfile, tediStub } from "./tedi-stub";
import type { TurnRow } from "./workspace-chat-rows";

export class GuestProfileError extends Error {}

/** The one line a reply shows when the workspace agent stands in. */
function fallback(reason: string) {
	return { note: `Answered by the workspace agent: ${reason}` };
}

interface GuestProfileHost {
	readonly env: WorkspaceEnv;
	readonly turn: (turnId: string) => TurnRow | undefined;
	readonly events: Pick<SqlEventLedger, "ofTurn">;
	readonly diagnostics: () => Partial<WorkspaceLogFields>;
}

export function createWorkspaceGuestProfile(
	host: GuestProfileHost,
	defaultTediId: (scope: WorkspaceScope) => Promise<string | null>,
) {
	/**
	 * Who answers a person who picked nobody: the workspace's default tedi
	 * when the sender may pick it, the same rule as a picked tedi. Null when
	 * no default is set; a note when the workspace agent answers instead.
	 */
	async function defaultAnswerer(
		scope: WorkspaceScope,
		actorId: string,
	): Promise<{ tediId: string } | { note: string } | null> {
		// Unreadable, the setting counts as unset: no line, the agent answers.
		const tediId = await defaultTediId(scope).catch((error) => {
			workspaceLog.warn("The workspace's default tedi could not be read", {
				event: "workspace.default_tedi_unreadable",
				error,
				...host.diagnostics(),
			});
			return null;
		});
		if (!tediId) return null;
		try {
			const db = coreDb(host.env);
			const [tedi, access] = await Promise.all([
				getTediById(db, tediId),
				workspaceGuestTediAccess(
					coreQueryDb(host.env),
					scope.organizationId,
					{ actorKind: "user", actorId },
					tediId,
				),
			]);
			if (
				!tedi ||
				tedi.organizationId !== scope.organizationId ||
				access === "denied"
			)
				return fallback(
					"You can’t select the default tedi. Choose another in Chat settings.",
				);
			const name = tedi.displayName ?? tedi.name;
			if (access === "paused")
				return fallback(
					`${name} is paused. Resume it in Team or choose another tedi in Chat settings.`,
				);
			if (tedi.retiredAt)
				return fallback(
					`${name} has been retired. Choose another tedi in Chat settings.`,
				);
			if (!tedi.isolateAgentId)
				return fallback(
					`${name} isn’t set up to answer chats. Ask an administrator to check its setup.`,
				);
			return { tediId };
		} catch (error) {
			workspaceLog.warn("The workspace's default tedi could not be checked", {
				event: "workspace.default_tedi_unavailable",
				error,
				...host.diagnostics(),
			});
			return fallback(
				"Access to the default tedi couldn’t be checked. Try again.",
			);
		}
	}

	async function guestProfile(
		scope: WorkspaceScope,
		turnId: string,
		tediId: string,
		userText: string,
		actorKind: ActorKind,
		personaOnly: boolean,
		withoutMemory: boolean,
	): Promise<GuestProfile> {
		const startedAt = Date.now();
		let stage = "core_reads";
		let tediLookupMs: number | undefined;
		let memoryAccessMs: number | undefined;
		try {
			const core = coreDb(host.env);
			// The tedi and memory-access reads overlap, so time each independently.
			const [tedi, memoryAccess] = await Promise.all([
				getTediById(core, tediId).then((row) => {
					tediLookupMs = Date.now() - startedAt;
					return row;
				}),
				personaOnly
					? null
					: Promise.all([
							getOsWorkspace(core, scope),
							loadOsWorkspacePermissionRows(core, {
								...scope,
								collaborators: false,
							}),
						]).then((rows) => {
							memoryAccessMs = Date.now() - startedAt;
							return rows;
						}),
			]);
			stage = "tedi_validation";
			if (
				!tedi ||
				tedi.organizationId !== scope.organizationId ||
				tedi.retiredAt ||
				!tedi.isolateAgentId
			)
				throw new Error("Guest tedi is unavailable in this organization");
			// A personal tedi's memory stays out of a workspace others can read.
			const workspace = memoryAccess?.[0];
			const permissions = memoryAccess?.[1];
			const withMemory =
				!withoutMemory &&
				!!workspace &&
				!!permissions &&
				guestMayUseMemory({
					tedi,
					workspace,
					edges: permissions.edges,
					links: permissions.links,
				});
			const rpcStartedAt = Date.now();
			stage = "profile_rpc";
			const profile = await tediStub(
				host.env,
				tedi.isolateAgentId,
			).guestProfile({
				tediId,
				organizationId: scope.organizationId,
				sessionKey: `workspace:${scope.workspaceId}`,
				userText: personaOnly ? "" : userText,
				trust: actorKind === "user" && withMemory ? "trusted" : "untrusted",
				...(personaOnly ? { personaOnly: true } : { compact: true, turnId }),
			});
			const finishedAt = Date.now();
			workspaceLog.info("A guest tedi profile loaded", {
				event: "workspace.guest_profile_loaded",
				...host.diagnostics(),
				traceId: turnId,
				durationMs: finishedAt - startedAt,
				tediLookupMs,
				memoryAccessMs,
				profileRpcMs: finishedAt - rpcStartedAt,
			});
			// Without memory leave out per-turn addenda, which carry recall.
			if (withMemory) return profile;
			return {
				...profile,
				...(withoutMemory
					? { systemPrompt: withoutOwnerNotes(profile.systemPrompt) }
					: {}),
				addenda: "",
			};
		} catch (error) {
			workspaceLog.warn("A guest tedi profile failed to load", {
				event: "workspace.guest_profile_failed",
				...host.diagnostics(),
				traceId: turnId,
				stage,
				durationMs: Date.now() - startedAt,
				tediLookupMs,
				memoryAccessMs,
			});
			throw new GuestProfileError(
				error instanceof Error ? error.message : String(error),
				{ cause: error },
			);
		}
	}

	/**
	 * Who a guest tedi's own skills and tools serve on this turn, read live,
	 * or null when the turn may not use them: only a turn a signed-in person
	 * sent to a tedi they may pick, not one an app, a tedi, a schedule or a
	 * share link started. `othersCanOpen` is the memory rule's test, negated.
	 */
	async function guestTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{ scope: GuestTurnScope; service: TediGuestService } | null> {
		const turn = host.turn(turnId);
		if (!turn?.tedi_id || turn.actor_kind !== "user") return null;
		const [started] = host.events.ofTurn(turnId, "turn.started");
		if (started?.type !== "turn.started" || started.fromAppId) return null;
		const senderUserId = turn.actor_id;
		const core = coreDb(host.env);
		const [tedi, allowed, workspace, permissions] = await Promise.all([
			getTediById(core, turn.tedi_id),
			isWorkspaceGuestTediAllowed(
				coreQueryDb(host.env),
				scope.organizationId,
				{ actorKind: "user", actorId: senderUserId },
				turn.tedi_id,
			),
			getOsWorkspace(core, scope),
			loadOsWorkspacePermissionRows(core, { ...scope, collaborators: false }),
		]);
		if (
			!allowed ||
			!tedi?.isolateAgentId ||
			tedi.retiredAt ||
			tedi.organizationId !== scope.organizationId
		)
			return null;
		const onlySender =
			workspace?.status === "active" &&
			workspaceOnlyOpenableBy({
				userId: senderUserId,
				workspace,
				edges: permissions.edges,
				links: permissions.links,
				alsoAllowed: [tedi.id],
			});
		return {
			scope: {
				tediId: tedi.id,
				organizationId: scope.organizationId,
				trust: "trusted",
				senderUserId,
				tediOwnerUserId:
					tedi.scope === "organization" ? null : (tedi.ownerUserId ?? null),
				workspaceId: scope.workspaceId,
				conversationId: turn.conversation_id,
				othersCanOpen: !onlySender,
			},
			service: tediStub(host.env, tedi.isolateAgentId),
		};
	}

	return {
		defaultAnswerer,
		guestProfile,
		guestTurn,
	};
}
