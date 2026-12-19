import type { HandOff, TurnPolicy } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { withWorkspaceCoreStore } from "./core-store";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getOrganizationAgentDefaults } from "@tedix/db/queries/organizations/policy";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	type ApprovalMode,
	ApprovalModeSchema,
	capApprovalMode,
	DEFAULT_APPROVAL_MODE,
	type ReadOnlyCommandPattern,
	workspaceHighestApprovalMode,
	workspaceMachineAccess,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import { readOnlyCommandList } from "./read-only-commands";
import { CommandRules } from "./command-rules";
import type { SqlEventLedger } from "./event-ledger";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { WireControlFrame } from "./wire-control-frames";
import {
	createWorkspaceGuestProfile,
	type GuestProfile,
} from "./workspace-guest-profile";

/** How long an object reuses the workspace's chat settings before rereading them. */
const SETTINGS_TTL_MS = 60_000;

/** The workspace row's chat settings, defaults applied. */
interface WorkspaceChatSettings {
	defaultTediId: string | null;
	machineAccess: boolean;
	highestApprovalMode: ApprovalMode;
	/** Command shapes that only read, from the organization or the platform. */
	readOnlyCommands: ReadOnlyCommandPattern[];
	/** The organization's mode for a person who picked none; null if unset. */
	defaultApprovalMode: ApprovalMode | null;
	readAt: number;
}

/**
 * A person's mode before they pick one: the organization's default when it
 * set one, else "Ask for changes" where only they can open the workspace and
 * how the chat has always asked elsewhere.
 */
function defaultApprovalMode(
	onlyOwner: boolean,
	organizationDefault: ApprovalMode | null | undefined,
): ApprovalMode {
	if (organizationDefault) return organizationDefault;
	return onlyOwner ? "ask_for_changes" : DEFAULT_APPROVAL_MODE;
}

interface WorkspaceTurnPolicyHost {
	readonly env: WorkspaceEnv;
	readonly turnPolicies: Pick<
		Map<string, TurnPolicy>,
		"clear" | "delete" | "get" | "set"
	>;
	readonly store: WorkspaceStorage;
	readonly control: (ws: WebSocket, frame: WireControlFrame) => void;
	readonly ctx: DurableObjectState;
	readonly bindScope: (scope: WorkspaceScope) => void;
	readonly conversationRow: (conversationId: string) => {
		archived_at: string | null;
		pinned_at: string | null;
	};
	readonly runningTurnIn: (conversationId: string) => TurnRow | undefined;
	readonly turn: (turnId: string) => TurnRow | undefined;
	readonly events: Pick<SqlEventLedger, "ofTurn">;
	readonly diagnostics: (
		more?: () => Partial<WorkspaceLogFields>,
	) => Partial<WorkspaceLogFields>;
	readonly guestProfiles: Pick<Map<string, GuestProfile>, "get" | "delete">;
	sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
		displayText: string,
	): Promise<unknown>;
}

export function createWorkspaceTurnPolicy(host: WorkspaceTurnPolicyHost) {
	let chatSettings: WorkspaceChatSettings | null = null;

	/** Reuse recent chat settings unless a mode pick needs the current ceiling. */
	async function readSettings(
		scope: WorkspaceScope,
		refresh = false,
	): Promise<WorkspaceChatSettings> {
		const held = chatSettings;
		if (!refresh && held && Date.now() - held.readAt < SETTINGS_TTL_MS)
			return held;
		const db = coreQueryDb(host.env);
		const [workspace, organization] = await Promise.all([
			getOsWorkspace(db, scope),
			// Unreadable, no command runs without asking and the platform default applies.
			getOrganizationAgentDefaults(db, scope.organizationId).catch(() => ({
				readOnlyCommands: [],
				defaultApprovalMode: undefined,
			})),
		]);
		const organizationMode = ApprovalModeSchema.safeParse(
			organization.defaultApprovalMode,
		);
		const settings = {
			defaultTediId: workspace?.defaultTediId ?? null,
			machineAccess: workspace ? workspaceMachineAccess(workspace) : false,
			highestApprovalMode: workspace
				? workspaceHighestApprovalMode(workspace)
				: DEFAULT_APPROVAL_MODE,
			readOnlyCommands: readOnlyCommandList(organization.readOnlyCommands),
			// An invalid value counts as unset.
			defaultApprovalMode: organizationMode.success
				? organizationMode.data
				: null,
			readAt: Date.now(),
		};
		if (chatSettings?.highestApprovalMode !== settings.highestApprovalMode)
			host.turnPolicies.clear();
		chatSettings = settings;
		return settings;
	}

	async function defaultTediId(scope: WorkspaceScope): Promise<string | null> {
		return (await readSettings(scope)).defaultTediId;
	}

	function pickedApprovalMode(conversationId: string, userId: string) {
		// Keep the person's old workspace-wide pick as the default for unconfigured chats.
		return (
			host.store.get<ApprovalMode>(
				`approval-mode:${conversationId}:${userId}`,
			) ?? host.store.get<ApprovalMode>(`approval-mode:${userId}`)
		);
	}

	async function approvalDefaults(scope: WorkspaceScope, userId: string) {
		const { highestApprovalMode: highest, defaultApprovalMode: orgDefault } =
			await readSettings(scope);
		const privateChat = await onlyOpenableBy(scope, userId).catch(() => false);
		return { mode: defaultApprovalMode(privateChat, orgDefault), highest };
	}

	async function explicitRunPolicy(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string,
	) {
		const settings = await readSettings(scope, true);
		const privateChat = await onlyOpenableBy(scope, userId);
		return {
			privateChat,
			machineAccess: settings.machineAccess,
			mode: capApprovalMode(
				pickedApprovalMode(conversationId, userId) ??
					defaultApprovalMode(privateChat, settings.defaultApprovalMode),
				settings.highestApprovalMode,
			),
		};
	}

	function sendCommandRules(ws: WebSocket, userId: string) {
		host.control(ws, {
			type: "command_rules",
			rules: new CommandRules(host.store).list(userId),
		});
	}

	/** Remembers a person's approval mode for one conversation. */
	async function setApprovalMode(
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string; mode: ApprovalMode },
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const { conversationId, userId } = input;
			if (typeof conversationId !== "string" || !conversationId)
				throw new Error("Choose a conversation first.");
			const mode = ApprovalModeSchema.parse(input.mode);
			const { highestApprovalMode: highest } = await readSettings(scope, true);
			host.conversationRow(conversationId);
			host.store.put(`approval-mode:${conversationId}:${userId}`, mode);
			const running = host.runningTurnIn(conversationId);
			if (running?.actor_id === userId)
				host.turnPolicies.delete(running.turn_id);
			return { mode: capApprovalMode(mode, highest), highest };
		});
	}

	/**
	 * What one turn may do, refreshed when its approval mode changes. Only a
	 * signed-in person's own message uses their mode and their computer; a turn an app, a tedi, a
	 * schedule or anyone else started asks every time and reaches no computer.
	 */
	async function turnPolicy(scope: WorkspaceScope, turnId: string) {
		const known = host.turnPolicies.get(turnId);
		if (known) return known;
		const turn = host.turn(turnId);
		const [started] = host.events.ofTurn(turnId, "turn.started");
		const personSent =
			turn?.actor_kind === "user" &&
			!(started?.type === "turn.started" && started.fromAppId);
		// Unreadable, the workspace counts as open to others.
		const shared =
			!personSent ||
			!turn ||
			!(await onlyOpenableBy(scope, turn.actor_id).catch(() => false));
		// Read the pick after the async checks so a concurrent change can't
		// put an old pick back into the turn cache.
		const settings = await readSettings(scope).catch(() => null);
		const picked =
			personSent && turn
				? pickedApprovalMode(turn.conversation_id, turn.actor_id)
				: undefined;
		const policy: TurnPolicy = {
			personSent,
			machineAccess: settings?.machineAccess ?? false,
			mode: capApprovalMode(
				picked ??
					(personSent
						? defaultApprovalMode(!shared, settings?.defaultApprovalMode)
						: DEFAULT_APPROVAL_MODE),
				settings?.highestApprovalMode ?? DEFAULT_APPROVAL_MODE,
			),
			shared,
			// Only the sender's own message in their private workspace.
			...(shared || !settings
				? {}
				: { readOnlyCommands: settings.readOnlyCommands }),
		};
		// Kept while the turn runs; a decision after it ended reads afresh.
		if (turn?.status === "running") host.turnPolicies.set(turnId, policy);
		return policy;
	}

	/**
	 * Whether this turn may hand the conversation on: a person sent it, not
	 * from an app, and it was not itself handed over, so a message is handed
	 * at most once.
	 */
	function mayHandOff(turnId: string): boolean {
		const [started] = host.events.ofTurn(turnId, "turn.started");
		return (
			started?.type === "turn.started" &&
			!started.fromAppId &&
			!started.handedFrom
		);
	}

	/**
	 * The tedi, named or by id, that answers next: one the sender may pick,
	 * the same rule as a picked tedi. Throws a refusal otherwise.
	 */
	async function handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">> {
		const roster = await getTedisByOrganization(
			coreDb(host.env),
			scope.organizationId,
		);
		const wanted = tedi.toLowerCase();
		const matches = roster.filter(
			(row) =>
				row.id === tedi ||
				[row.name, row.displayName, row.slug].some(
					(name) => name?.toLowerCase() === wanted,
				),
		);
		const [target] = matches;
		const allowed =
			matches.length === 1 &&
			!!target?.isolateAgentId &&
			(await isWorkspaceGuestTediAllowed(
				coreQueryDb(host.env),
				scope.organizationId,
				{ actorKind: "user", actorId: senderId },
				target.id,
			));
		if (!allowed || !target)
			throw new Error(
				`${tedi} is not a tedi the person who sent this message may pick, so the conversation stays with you.`,
			);
		const from = roster.find((row) => row.id === fromTediId);
		return {
			tediId: target.id,
			name: target.displayName ?? target.name,
			from: from ? (from.displayName ?? from.name) : "The workspace agent",
		};
	}

	/** The handed tedi answers the person's message in a turn of its own. */
	async function startHandOff(
		scope: WorkspaceScope,
		conversationId: string,
		turnId: string,
		input: TurnRequest,
		handOff: HandOff,
	) {
		const [started] = host.events.ofTurn(turnId, "turn.started");
		const question = started?.type === "turn.started" ? started.text : "";
		await host.sendTurn(
			scope,
			{
				conversationId,
				actorId: input.actorId,
				actorKind: "user",
				tediId: handOff.tediId,
				handedFrom: { tediId: input.tediId ?? null },
				text: `${handOff.from} handed this conversation to you with a note:\n${wrapUntrustedInput(handOff.note, "hand_off_note")}\n\nAnswer the person's message:\n${question}`,
			},
			`Handed to ${handOff.name}: ${handOff.note}`,
		);
	}

	/** Whether this is the person's own private workspace; unreadable counts as no. */
	async function privateTo(scope: WorkspaceScope, userId: string) {
		const workspace = await getOsWorkspace(coreQueryDb(host.env), scope).catch(
			() => undefined,
		);
		return (
			workspace?.status === "active" &&
			workspace.visibility === "private" &&
			workspace.ownerUserId === userId
		);
	}

	/** Whether nobody but this person can open the workspace, read live. */
	async function onlyOpenableBy(scope: WorkspaceScope, userId: string) {
		const core = coreDb(host.env);
		const [workspace, permissions] = await Promise.all([
			getOsWorkspace(core, scope),
			loadOsWorkspacePermissionRows(core, { ...scope, collaborators: false }),
		]);
		return (
			workspace?.status === "active" &&
			workspaceOnlyOpenableBy({
				userId,
				workspace,
				edges: permissions.edges,
				links: permissions.links,
			})
		);
	}

	return {
		pickedApprovalMode,
		approvalDefaults,
		explicitRunPolicy,
		sendCommandRules,
		setApprovalMode,
		turnPolicy,
		...createWorkspaceGuestProfile(host, defaultTediId),
		mayHandOff,
		handOffTarget,
		startHandOff,
		privateTo,
		onlyOpenableBy,
	};
}
