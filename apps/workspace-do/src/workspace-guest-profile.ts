import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { guestMayUseMemory } from "./guest-memory";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import { renderTediCatalog, type TediGuestService } from "./tedi";
import type { TurnRow } from "./workspace-chat-rows";

/** How long the default tedi's profile or guest catalog may take. */
const DEFAULT_TEDI_PROFILE_TIMEOUT_MS = 4_000;

export interface GuestProfile {
	systemPrompt: string;
	addenda: string;
}

export class GuestProfileError extends Error {}

/** The one line a reply shows when the workspace agent stands in. */
export function unavailableDefaultNote(name: string): string {
	return `Answered by the workspace agent: ${name} is not available.`;
}

/** A tedi's own object as a guest turn calls it. */
type TediObject = TediGuestService & {
	guestProfile(input: {
		tediId: string;
		organizationId: string;
		sessionKey: string;
		userText: string;
		trust: "trusted" | "untrusted";
		personaOnly?: true;
	}): Promise<GuestProfile>;
};

interface GuestProfileHost {
	readonly env: WorkspaceEnv;
	readonly turn: (turnId: string) => TurnRow | undefined;
	readonly events: Pick<SqlEventLedger, "ofTurn">;
	readonly diagnostics: () => Partial<WorkspaceLogFields>;
	readonly guestProfiles: Pick<Map<string, GuestProfile>, "get" | "delete">;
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
	): Promise<{ tediId: string; name: string } | { note: string } | null> {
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
			const [tedi, allowed] = await Promise.all([
				getTediById(db, tediId),
				isWorkspaceGuestTediAllowed(
					coreQueryDb(host.env),
					scope.organizationId,
					{ actorKind: "user", actorId },
					tediId,
				),
			]);
			const name = tedi?.displayName ?? tedi?.name ?? "The default tedi";
			return allowed && tedi?.isolateAgentId && !tedi.retiredAt
				? { tediId, name }
				: { note: unavailableDefaultNote(name) };
		} catch (error) {
			workspaceLog.warn("The workspace's default tedi could not be checked", {
				event: "workspace.default_tedi_unavailable",
				error,
				...host.diagnostics(),
			});
			return { note: unavailableDefaultNote("The default tedi") };
		}
	}

	/** The default tedi's profile, or null when it fails or is slow. */
	async function defaultTediProfile(
		scope: WorkspaceScope,
		tediId: string,
		text: string,
		personaOnly: boolean,
	): Promise<GuestProfile | null> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				guestProfile(scope, tediId, text, "user", personaOnly),
				new Promise<null>((resolve) => {
					timer = setTimeout(
						() => resolve(null),
						DEFAULT_TEDI_PROFILE_TIMEOUT_MS,
					);
				}),
			]);
		} catch (error) {
			workspaceLog.warn("The default tedi's profile did not load", {
				event: "workspace.default_tedi_unavailable",
				error,
				...host.diagnostics(),
			});
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	function takeGuestProfile(turnId: string): GuestProfile | undefined {
		const profile = host.guestProfiles.get(turnId);
		host.guestProfiles.delete(turnId);
		return profile;
	}

	async function guestProfile(
		scope: WorkspaceScope,
		tediId: string,
		userText: string,
		actorKind: ActorKind,
		personaOnly: boolean,
	): Promise<GuestProfile> {
		const tedi = await getTediById(coreDb(host.env), tediId);
		if (
			!tedi ||
			tedi.organizationId !== scope.organizationId ||
			!tedi.isolateAgentId
		)
			throw new Error("Guest tedi is not in this organization");
		// A personal tedi's memory stays out of a workspace others can read.
		const core = coreDb(host.env);
		let withMemory = false;
		if (!personaOnly) {
			const [workspace, permissions] = await Promise.all([
				getOsWorkspace(core, scope),
				loadOsWorkspacePermissionRows(core, { ...scope, collaborators: false }),
			]);
			withMemory =
				!!workspace &&
				guestMayUseMemory({
					tedi,
					workspace,
					edges: permissions.edges,
					links: permissions.links,
				});
		}
		const profile = await tediService(tedi.isolateAgentId)
			.guestProfile({
				tediId,
				organizationId: scope.organizationId,
				sessionKey: `workspace:${scope.workspaceId}`,
				userText: personaOnly ? "" : userText,
				trust: actorKind === "user" && withMemory ? "trusted" : "untrusted",
				...(personaOnly ? { personaOnly: true } : {}),
			})
			.catch((error: unknown) => {
				throw new GuestProfileError(
					error instanceof Error ? error.message : String(error),
					{ cause: error },
				);
			});
		// Without memory the tedi answers with its persona alone: its per-turn
		// addenda carry memory recall, so they are left out too.
		return withMemory ? profile : { ...profile, addenda: "" };
	}

	/** The guest calls on a tedi's own object. */
	function tediService(isolateAgentId: string): TediObject {
		return durableObjectStubByName(
			host.env.TEDI_AGENT,
			host.env,
			isolateAgentId,
		) as unknown as TediObject;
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
			service: tediService(tedi.isolateAgentId),
		};
	}

	/** The guest tedi's skills and tool groups for its prompt, or null. */
	async function guestCatalog(scope: WorkspaceScope, turnId: string) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const guest = await guestTurn(scope, turnId);
			if (!guest) return null;
			const catalog = await Promise.race([
				guest.service.guestToolCatalog(guest.scope),
				new Promise<null>((resolve) => {
					timer = setTimeout(
						() => resolve(null),
						DEFAULT_TEDI_PROFILE_TIMEOUT_MS,
					);
				}),
			]);
			return catalog ? renderTediCatalog(catalog) : null;
		} catch (error) {
			workspaceLog.warn("The tedi's skills and tools did not load", {
				event: "workspace.tedi_catalog_unavailable",
				error,
				...host.diagnostics(),
			});
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		defaultAnswerer,
		defaultTediProfile,
		takeGuestProfile,
		guestProfile,
		guestTurn,
		guestCatalog,
	};
}
