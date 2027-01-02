import { ORPCError } from "@orpc/server";
import {
	MACHINE_COMMAND_NOT_FOUND,
	MACHINE_COMMAND_RECOVERY_INELIGIBLE,
	MACHINE_REQUEST_BUSY,
	MACHINE_RETRY_PRIVATE_WORKSPACE,
	WorkspaceMachineInputSchema,
	type WorkspaceMachineResult,
} from "@tedix/api-contract/schemas/workspace-machine";

import {
	COMPUTER_ACCESS_OFF,
	workspaceMachineAccess,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { coreDb } from "@tedix/db/core-store/scope";
import { findMachineDeviceForName } from "@tedix/db/queries/machine-devices";
import {
	listMachineOwners,
	listMachines,
} from "@tedix/db/queries/machines/reports";
import { getMachineWritesOff } from "@tedix/db/queries/runner-policy";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { browserChatKey, workspaceChatName } from "./browser-chat-key";
import { readStoredMachineToolInput } from "./machine-claim-round";
import { commandRecoveryWindow } from "./machine-command-recovery";
import { terminalOpenGrant } from "./machine-terminals";
import {
	machineConnectionStub,
	pushMachineToolCalls,
} from "./machine-connections";
import { toMachineToolCall } from "./machine-tool-call-model";
import {
	queueMachineToolCall,
	readMachineToolCallFor,
} from "./machine-tool-call-queue";
import {
	readQueuedMachineCall,
	recoverQueuedMachineCommand,
} from "./organization-machine";
import { listOrganizationMachines } from "./organization-machine-list";

const refused = (message: string): WorkspaceMachineResult => ({
	status: "refused",
	message,
});

function commandOrigin(request: {
	organizationId: string;
	workspaceId: string;
	userId: string;
	conversationId: string;
	sourceTurnId: string;
}) {
	return sha256Hex(
		JSON.stringify([
			request.organizationId,
			request.workspaceId,
			request.userId,
			request.conversationId,
			request.sourceTurnId,
		]),
	);
}

/**
 * The workspace agent using a machine for the person who sent a chat turn.
 * Called only by the dedicated WorkerEntrypoint. The store asserts who sent
 * the turn; the person's membership, their build access to the workspace and
 * the guest tedi are read live here on every call, and the machine and tool
 * rules are the ones every other caller gets.
 *
 * Without computer access, only browser tabs on the sender's own computer are reachable. Where other people can
 * open the workspace, only a machine whose runners all sign in as the sender
 * is listed or called; a machine nobody is known to own is refused there.
 *
 * A call made while the person addressed a tedi is queued under that tedi,
 * like the calls a tedi makes from its own chat. The person is signed in and
 * sent the turn, so the tedi may use the write tools a machine accepts.
 */
export async function useWorkspaceMachine(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceMachineResult> {
	const parsed = WorkspaceMachineInputSchema.safeParse(input);
	if (!parsed.success) {
		if (parsed.error.issues.some((issue) => issue.path[0] === "callId"))
			return refused(
				"Use the call ID returned when the machine request was queued.",
			);
		return refused(
			"The machine request is invalid: name a machine, one of the machine tools and that tool's input.",
		);
	}
	const request = parsed.data;
	const orgId = request.organizationId;
	const deps = { db: coreDb(env), env };
	try {
		const workspace = await getOsWorkspace(deps.db, request);
		if (!workspace || workspace.status !== "active")
			return refused("This workspace is unavailable.");
		const browser = request.browserConversation;
		const browserAutomation =
			request.op === "call" && request.browserAutomation;
		if (browserAutomation && !browser) return refused(COMPUTER_ACCESS_OFF);
		if (!browser && !workspaceMachineAccess(workspace))
			return refused(COMPUTER_ACCESS_OFF);
		if (browser) {
			if (request.op === "call") {
				if (browserAutomation && request.browserMessageAt)
					return refused(
						"An automation cannot resume a tab after human control.",
					);
				if (
					request.call.tool !== "browser_tab" ||
					request.conversationId !== browser ||
					request.discovery ||
					request.retryOnReconnect ||
					request.privateRead ||
					request.underGrant
				)
					return refused(COMPUTER_ACCESS_OFF);
				const checked = parseMachineToolInput(
					"browser_tab",
					request.call.input,
				);
				if (
					!checked.ok ||
					![
						"open",
						"navigate",
						"list",
						"snapshot",
						"click",
						"type",
						"press",
						"hover",
						"scroll",
						"select",
						"wait_for",
						"confirm",
						"handoff",
						"close",
					].includes(String(checked.input.action))
				)
					return refused(
						"Only browser steps without file access are available in this chat.",
					);
				const action = String(checked.input.action);
				if (
					browserAutomation &&
					!["open", "navigate", "list", "snapshot", "close"].includes(action)
				)
					return refused(
						"This automation can only open and read Desktop browser tabs.",
					);
				if (
					["open", "navigate"].includes(action) &&
					!request.browserMessageAt &&
					!browserAutomation
				)
					return refused("Wait for the person to ask in this chat.");
			} else if (request.op !== "list" && request.op !== "read")
				return refused(COMPUTER_ACCESS_OFF);
		}
		const member = await getMemberByUserId(deps.db, orgId, request.userId);
		if (member?.status !== "active" || !member.userId)
			return refused("An active organization membership is required.");
		const role = await readWorkspaceSessionRole(
			deps.db,
			request.workspaceId,
			request.userId,
		);
		if (role !== "build")
			return refused(
				"You need build access to this workspace to use a machine from its chat.",
			);
		let requester: { type: "user" | "tedi"; id: string; admin: boolean } = {
			type: "user",
			id: member.userId,
			admin: member.role === "owner" || member.role === "admin",
		};
		const tediId =
			request.tediId ?? (browser ? workspace.defaultTediId : undefined);
		let tediName: string | undefined;
		if (browser && !tediId)
			return refused("Choose a tedi in this chat to share a browser tab.");
		if (tediId) {
			const tedi = await getTediById(deps.db, tediId);
			if (
				!tedi ||
				tedi.retiredAt !== null ||
				!(await isWorkspaceGuestTediAllowed(
					deps.db,
					orgId,
					{ actorKind: "user", actorId: request.userId },
					tediId,
				))
			)
				return refused("This tedi cannot act for you in this workspace.");
			requester = { type: "tedi", id: tediId, admin: false };
			tediName = tedi.displayName ?? tedi.name;
		}
		// Where other people can open the chat, only the sender's own computer
		// is ever used: the one their runner reports from under their sign-in.
		const permissions = await loadOsWorkspacePermissionRows(deps.db, {
			...request,
			collaborators: false,
		});
		const shared = !workspaceOnlyOpenableBy({
			userId: request.userId,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
		});
		if (
			(request.op === "call" || request.op === "read") &&
			request.privateRead &&
			(shared ||
				(request.op === "call" &&
					request.call.tool !== "read_file" &&
					request.call.tool !== "find_files"))
		)
			return refused("The automatic file read requires a private workspace.");
		// A listing also says which machines are the sender's own, so the
		// store knows where a read-only command may run without asking.
		const senderBrowser =
			request.op === "call" &&
			request.call.tool === "browser_tab" &&
			(browser || request.browserMessageAt !== undefined);
		const owners =
			browser || senderBrowser || shared || request.op === "list"
				? await listMachineOwners(deps.db, { orgId })
				: new Map<string, string | null>();
		const yours = (machineName: string) =>
			owners.get(machineName.toLowerCase()) === `user:${member.userId}`;
		switch (request.op) {
			case "list": {
				const machines = (await listOrganizationMachines(deps, orgId)).map(
					(machine) => ({
						...machine,
						ownedBySender: yours(machine.machineName),
					}),
				);
				return {
					status: "machines",
					machines: browser
						? machines
								.filter(
									(m) =>
										m.ownedBySender && m.machineTools.includes("browser_tab"),
								)
								.map((m) => ({ ...m, machineTools: ["browser_tab"] }))
						: shared
							? machines.filter((machine) => machine.ownedBySender)
							: machines,
				};
			}
			case "grantCovers": {
				const { machine: machineName, tool, input: raw } = request.call;
				const checked = parseMachineToolInput(tool, raw);
				return {
					status: "grant",
					covered:
						tool === "terminal_open" &&
						requester.type === "tedi" &&
						checked.ok &&
						(await terminalOpenGrant(deps, {
							orgId,
							tediId: requester.id,
							machineName,
							input: checked.input,
						})) !== undefined,
				};
			}
			case "call": {
				const name = request.call.machine;
				if (senderBrowser && !yours(name))
					return refused("Use a browser tab on your own computer.");
				if (request.retryOnReconnect && shared)
					return refused(MACHINE_RETRY_PRIVATE_WORKSPACE);
				if (shared && owners.has(name.toLowerCase()) && !yours(name))
					return refused(
						owners.get(name.toLowerCase()) === null
							? `Tedix does not know whose computer ${name} is, so it cannot be used from a workspace other people can open. Its owner can sign in again on it, or use their private workspace.`
							: `${name} is another person's computer. In a workspace other people can open, only the computer of the person who sent the message can be used.`,
					);
				const queued = await queueMachineToolCall(deps, {
					orgId,
					requester,
					tediMayWrite: true,
					workspaceChat: true,
					workspacePerson: member.userId,
					browserMessageAt:
						request.call.tool === "browser_tab"
							? request.browserMessageAt
							: undefined,
					browserAccess:
						senderBrowser &&
						tediName &&
						request.conversationId &&
						(request.browserMessageAt || browserAutomation)
							? {
									personId: member.userId,
									tediName,
									...(!browser ? { workspaceId: request.workspaceId } : {}),
								}
							: undefined,
					underGrant: request.underGrant,
					workspaceCommandRetryOwner: request.retryOnReconnect
						? member.userId
						: undefined,
					workspaceCommandChat:
						request.conversationId && !request.discovery
							? workspaceChatName({
									...request,
									sharedOnly: Boolean(browser),
									conversationId: request.conversationId,
								})
							: undefined,
					workspaceCommandOrigin:
						(request.call.tool === "open_workspace" ||
							(request.call.tool === "run_command" &&
								request.call.input.background === true)) &&
						request.conversationId &&
						request.sourceTurnId
							? await commandOrigin({
									...request,
									conversationId: request.conversationId,
									sourceTurnId: request.sourceTurnId,
								})
							: undefined,
					input: {
						...request.call,
						commandChat: undefined,
						replyConversationId: undefined,
					},
				});
				return {
					status: "queued",
					callId: queued.callId,
					callStatus: queued.status,
				};
			}
			case "readCheckout":
			case "pollCommandEnded": {
				const lookup = { orgId, id: request.callId };
				const checkout = request.op === "readCheckout";
				let row = await readQueuedMachineCall(deps, lookup);
				if (
					row?.tool !== (checkout ? "open_workspace" : "run_command") ||
					row.requestedByType !== requester.type ||
					row.requestedById !== requester.id ||
					readStoredMachineToolInput(row.input).workspaceCommandOrigin !==
						(await commandOrigin(request)) ||
					(shared && !yours(row.machineName))
				)
					return refused(
						checkout
							? "Checkout not found for this conversation."
							: MACHINE_COMMAND_NOT_FOUND,
					);
				if (request.op === "readCheckout")
					return { status: "call", call: toMachineToolCall(row) };
				const recovery =
					request.allowRecovery && !shared ? commandRecoveryWindow(row) : null;
				if (recovery) {
					const machine = { orgId, machineName: row.machineName };
					const device = await findMachineDeviceForName(deps.db, machine);
					if (
						device?.id !== recovery.deviceId ||
						device.revokedAt ||
						device.ownerAccount !== `user:${member.userId}` ||
						(await getMachineWritesOff(deps.db, orgId))
					)
						return refused(MACHINE_COMMAND_RECOVERY_INELIGIBLE);
					const reconnected =
						Date.parse(device.lastSeenAt ?? "") > recovery.firstExpiry ||
						(await machineConnectionStub(env, machine)?.deviceReconnectedAfter(
							recovery.deviceId,
							recovery.firstExpiry,
						));
					// A returning runner can check in before it advertises command tools.
					const ready =
						reconnected &&
						(await listMachines(deps.db, { orgId })).some(
							(candidate) =>
								candidate.machineName === machine.machineName &&
								["run_command", "read_command_output", "stop_command"].every(
									(tool) =>
										candidate.machineTools.some(
											(accepted) => accepted === tool,
										),
								),
						);
					const now = Date.now();
					if (now < recovery.deadline) {
						if (!ready) return { status: "commandEvent", terminal: null };
						const recovered = await recoverQueuedMachineCommand(deps, {
							...lookup,
							firstExpiry: row.expiresAt,
							deadline: new Date(recovery.deadline).toISOString(),
							at: new Date(now).toISOString(),
						});
						if (recovered) await pushMachineToolCalls(env, machine);
					}
					// Stop, another poll, or the machine may have changed the original row.
					row = await readQueuedMachineCall(deps, lookup);
					if (!row) return refused(MACHINE_COMMAND_NOT_FOUND);
				}
				const { status, finishedAt } = row;
				return {
					status: "commandEvent",
					terminal:
						finishedAt &&
						(status === "done" || status === "failed" || status === "expired")
							? {
									event: {
										eventId: `evt_machine_command_${row.id}`,
										timestamp: finishedAt,
										data: { organization_id: orgId, call_id: row.id, status },
									},
									call: toMachineToolCall(row),
								}
							: null,
				};
			}
			case "read":
				if (browser) {
					const row = await readQueuedMachineCall(deps, {
						orgId,
						id: request.callId,
					});
					if (
						row?.tool !== "browser_tab" ||
						!yours(row.machineName) ||
						row.requestedByType !== requester.type ||
						row.requestedById !== requester.id ||
						readStoredMachineToolInput(row.input).commandSession !==
							(await browserChatKey(env, {
								orgId,
								requester,
								personId: member.userId,
								kind: "workspace",
								chat: workspaceChatName({
									...request,
									conversationId: browser,
									sharedOnly: true,
								}),
							}))
					)
						return refused("No browser result for this chat.");
					return { status: "call", call: toMachineToolCall(row) };
				}
				return {
					status: "call",
					call: await readMachineToolCallFor(deps, {
						orgId,
						requester,
						callId: request.callId,
						workspaceBrowser:
							request.conversationId === undefined
								? undefined
								: {
										personId: member.userId,
										chat: workspaceChatName({
											...request,
											conversationId: request.conversationId,
										}),
									},
					}),
				};
		}
	} catch (error) {
		// The machine rules refuse in words meant for the caller; anything else exposes no internals.
		if (error instanceof ORPCError && typeof error.message === "string")
			return refused(error.message);
		return refused(MACHINE_REQUEST_BUSY);
	}
}
