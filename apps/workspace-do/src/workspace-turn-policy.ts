import type { HandOff, TurnPolicy } from "./workspace-binding-call";
import { memberAgentDefaults } from "./member-agent-defaults";
import { PERSONAL_AGENT_DEFAULTS } from "@tedix/api-contract/schemas/user-settings";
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
import { createWorkspaceGuestProfile } from "./workspace-guest-profile";
import { followsTediApproval } from "./workspace-tedi-approval-answers";

/** How long an object reuses the workspace's chat settings before rereading them. */
const SETTINGS_TTL_MS = 60_000;

export function rememberApprovalMode(
	store: WorkspaceStorage,
	conversationId: string,
	userId: string,
	mode: ApprovalMode,
) {
	store.put(`approval-mode:${conversationId}:${userId}`, mode);
}

/** The workspace row's chat settings, defaults applied. */
interface WorkspaceChatSettings {
	defaultTediId: string | null;
	machineAccess: boolean;
	highestApprovalMode: ApprovalMode;
	/** Command shapes that only read, from the organization or the platform. */
	readOnlyCommands: ReadOnlyCommandPattern[];
	/** The organization's mode for a person who picked none; null if unset. */
	defaultApprovalMode: ApprovalMode | null;
	backgroundCeiling: ApprovalMode;
	personalDefaultsAllowed: boolean;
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
				backgroundCeiling: "read_only" as const,
				unavailable: true,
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
			backgroundCeiling: organization.backgroundCeiling ?? "auto",
			personalDefaultsAllowed: Boolean(
				workspace?.status === "active" && !("unavailable" in organization),
			),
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

	function pickedApprovalMode(conversationId: string | null, userId: string) {
		// Keep the person's old workspace-wide pick as the default for unconfigured chats.
		return (
			(conversationId
				? host.store.get<ApprovalMode>(
						`approval-mode:${conversationId}:${userId}`,
					)
				: undefined) ?? host.store.get<ApprovalMode>(`approval-mode:${userId}`)
		);
	}

	async function approvalDefaults(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string | null,
	) {
		const settings = await readSettings(scope, true);
		const privateChat = await onlyOpenableBy(scope, userId).catch(() => false);
		return personalModes(scope, userId, conversationId, privateChat, settings);
	}

	async function personalModes(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string | null,
		privateChat: boolean,
		settings: WorkspaceChatSettings,
		newPick?: ApprovalMode,
	) {
		const prefs = await memberAgentDefaults(host.env, scope, userId);
		const picked = newPick ?? pickedApprovalMode(conversationId, userId);
		const highest = settings.highestApprovalMode;
		const inherited = capApprovalMode(
			picked ?? defaultApprovalMode(privateChat, settings.defaultApprovalMode),
			highest,
		);
		const ceiling = capApprovalMode(
			settings.defaultApprovalMode ?? "auto",
			highest,
		);
		// The person's routine-chat default only loosens: it never pulls a chat
		// below what the organization's default already starts it in.
		const routine = capApprovalMode(
			PERSONAL_AGENT_DEFAULTS.routineChat.mode,
			ceiling,
		);
		const mode =
			!picked &&
			settings.personalDefaultsAllowed &&
			prefs?.routineChat &&
			capApprovalMode(inherited, routine) !== routine
				? routine
				: inherited;
		const background =
			settings.personalDefaultsAllowed && prefs?.backgroundWork
				? capApprovalMode(
						picked ?? PERSONAL_AGENT_DEFAULTS.backgroundWork.mode,
						capApprovalMode(settings.backgroundCeiling, ceiling),
					)
				: inherited;
		return {
			mode,
			highest,
			...(background !== mode ? { backgroundMode: background } : {}),
		};
	}

	async function explicitRunPolicy(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string,
		memberChat: boolean,
		initialApprovalMode?: ApprovalMode,
	) {
		const settings = await readSettings(scope, true);
		const privateChat = await onlyOpenableBy(scope, userId);
		const defaults = memberChat
			? await personalModes(
					scope,
					userId,
					conversationId,
					privateChat,
					settings,
					initialApprovalMode,
				)
			: undefined;
		const picked = pickedApprovalMode(conversationId, userId);
		return {
			privateChat,
			machineAccess: settings.machineAccess,
			mode: capApprovalMode(
				defaults?.backgroundMode ??
					defaults?.mode ??
					picked ??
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
			const settings = await readSettings(scope, true);
			const effective = await personalModes(
				scope,
				userId,
				conversationId,
				false,
				settings,
				mode,
			);
			host.conversationRow(conversationId);
			rememberApprovalMode(host.store, conversationId, userId, mode);
			const running = host.runningTurnIn(conversationId);
			if (running?.actor_id === userId)
				host.turnPolicies.delete(running.turn_id);
			return effective;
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
		const memberChat =
			personSent &&
			started?.type === "turn.started" &&
			started.memberChat === true;
		const settings = memberChat
			? await readSettings(scope, true)
			: await readSettings(scope).catch(() => null);
		const defaults =
			memberChat && settings
				? await personalModes(
						scope,
						turn.actor_id,
						turn.conversation_id,
						!shared,
						settings,
					)
				: undefined;
		const picked =
			personSent && turn
				? pickedApprovalMode(turn.conversation_id, turn.actor_id)
				: undefined;
		// A connection confirmation never grants permission to repeat actions.
		const resumeRead =
			started?.type === "turn.started" && !!started.resumeReadOfTurnId;
		const policy: TurnPolicy = {
			personSent,
			machineAccess: !resumeRead && (settings?.machineAccess ?? false),
			backgroundMode: resumeRead ? "read_only" : defaults?.backgroundMode,
			mode: resumeRead
				? "read_only"
				: capApprovalMode(
						picked ??
							defaults?.mode ??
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
		if (!memberChat && turn?.status === "running")
			host.turnPolicies.set(turnId, policy);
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
			!started.handedFrom &&
			// Another tedi would not know which calls were already decided.
			!followsTediApproval(host.store, turnId)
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
