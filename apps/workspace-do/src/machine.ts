import { CallNotApplied } from "./call-failure";
import {
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import { BuiltInLocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	MACHINE_TOOL_NAMES,
	machineToolNotAccepted,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	MACHINE_REQUEST_BUSY,
	type WorkspaceMachineInput,
	type WorkspaceMachineResult,
} from "@tedix/api-contract/schemas/workspace-machine";
import type { WorkspaceScope } from "./env";
import {
	buildCommandFollowup,
	machineRpc,
	type MachinePicture,
	showMachineCall,
	type MachineCallInput,
} from "./machine-rpc";
import {
	commandSummaryLabel,
	type CommandFollowup,
} from "./workspace-command-summary";

export const MACHINE_UNAVAILABLE =
	"A machine can be used only in a turn that a signed-in person sent themself. It is not available to scheduled turns or to turns a tedi or an app started.";

/** How long a call waits for the machine before it hands back a call id. */
const WAIT_MS = 20_000;
const POLL_MS = 1_500;
/** A browser step ends within a second or two, and the next one waits for it. */
const BROWSER_POLL_MS = 400;
/** How long starting a run waits for a runner to take the wake. */
const WAKE_WAIT_MS = 5_000;

export interface MachineService {
	useMachine(input: WorkspaceMachineInput): Promise<WorkspaceMachineResult>;
}

export type InvestigationBlockCode =
	| "command_unavailable"
	| "location_required"
	| "machine_not_found"
	| "lookup_failed"
	| "access_refused";

/** Why a background investigation was not queued, checked before queueing. */
export interface InvestigationBlock {
	code: InvestigationBlockCode;
	reason: string;
	/** The same machine and source, where a read-only file search could run. */
	readOnly?: { machine: string; workspace?: string };
}

const LOOKUP_FAILED =
	"Tedix couldn't check the computer just now, so nothing started. Ask again in a moment.";

/**
 * Checks before queueing whether an investigation can start, and names the
 * reason when it cannot. Undefined means the normal call path decides.
 */
export async function investigationBlock(
	listMachines: () => Promise<WorkspaceMachineResult>,
	input: MachineCallInput,
): Promise<InvestigationBlock | undefined> {
	if (typeof input?.machine !== "string") return;
	const command = parseMachineToolInput("run_command", input.input);
	const folder = command.ok ? command.input.folder : undefined;
	const workspace = command.ok ? command.input.workspace : undefined;
	let listed: WorkspaceMachineResult;
	try {
		listed = await listMachines();
	} catch {
		return { code: "lookup_failed", reason: LOOKUP_FAILED };
	}
	if (listed.status !== "machines")
		return listed.status === "refused" &&
			listed.message !== MACHINE_REQUEST_BUSY
			? { code: "access_refused", reason: listed.message }
			: { code: "lookup_failed", reason: LOOKUP_FAILED };
	const wanted = input.machine.toLowerCase();
	const machine = listed.machines.find(
		(candidate) => candidate.machineName.toLowerCase() === wanted,
	);
	if (!machine)
		return {
			code: "machine_not_found",
			reason: `No computer named "${input.machine}" is available in this chat, so nothing started.`,
		};
	if (!machine.machineTools.includes("run_command"))
		return {
			code: "command_unavailable",
			reason: `${machine.machineName} doesn't accept commands, so the background search couldn't start.`,
			// find_files searches the repository or a checkout, never another folder.
			...(folder === undefined &&
			(["find_files", "read_file"] as const).every((tool) =>
				machine.machineTools.includes(tool),
			)
				? {
						readOnly: {
							machine: machine.machineName,
							...(typeof workspace === "string" ? { workspace } : {}),
						},
					}
				: {}),
		};
	if (!folder && !workspace)
		return {
			code: "location_required",
			reason: machine.machineTools.includes("open_workspace")
				? "The search didn't start because it needs an approved folder or checkout. Would you like to search a separate checkout of the connected repository? No settings change is needed."
				: "The background search needs an approved folder or checkout on the computer, so nothing started.",
		};
}

/**
 * A machine of the organization, used for the person who sent the turn. This
 * only names who is acting and carries the call: the API decides, when the
 * call is made, whether that person may use a machine from this workspace and
 * whether the machine accepts the tool. A refusal comes back as its reason.
 */
export function workspaceMachine(deps: {
	scope: WorkspaceScope;
	/** The signed-in person who sent the turn. */
	userId: string;
	conversationId?: string;
	browserOnly?: boolean;
	browserAutomation?: boolean;
	sourceTurnId?: string;
	browserMessageAt?: () => number | undefined;
	/** The tedi the person addressed; its calls are queued under the tedi. */
	tediId?: string | null;
	api: MachineService;
	wait?: (ms: number) => Promise<void>;
	signal?: AbortSignal;
	waitUntil?: (promise: Promise<unknown>) => void;
	onCommandPreflight?: (ownedBySender: boolean) => void;
	subscribeCommand?: (
		callId: string,
		summaryLabel?: string,
		followup?: CommandFollowup,
	) => Promise<void>;
	subscribeContinuation?: (
		callId: string,
		kind: "checkout" | "review",
	) => Promise<void>;
	combineBackgroundResults?: (input: { jobs?: unknown }) => Promise<unknown>;
	/** Shows the model a picture a machine returned; says why it cannot. */
	viewPicture?: (picture: MachinePicture) => string | undefined;
	waitForFile?: boolean;
	privateRead?: true;
	/** Keep a slow read attached to the turn after its sandbox code finishes. */
	followFile?: (
		machine: string,
		read: (active: () => boolean) => Promise<string>,
	) => void;
	/** Shows why an investigation did not start, with any authorized offer. */
	blockInvestigation?: (
		block: InvestigationBlock,
	) => Promise<{ offerId?: string }>;
}) {
	const wait =
		deps.wait ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const acting = {
		...deps.scope,
		userId: deps.userId,
		...(deps.browserOnly ? { browserConversation: deps.conversationId } : {}),
		...(deps.tediId ? { tediId: deps.tediId } : {}),
	};
	const { list, listMachines, readCall, queueCall } = machineRpc(deps, acting);
	let orderedSubmission = Promise.resolve();
	/** Calls nobody was asked about, because the owner's grant covers them. */
	const underGrant = new WeakSet<object>();
	return {
		/**
		 * The result for an investigation that cannot start: nothing is queued
		 * and no later result follows. Undefined when the call may proceed.
		 */
		async blockedInvestigation(input: MachineCallInput) {
			if (input?.investigate === undefined) return;
			const block = await investigationBlock(listMachines, input);
			if (!block) return;
			const offerId = (await deps.blockInvestigation?.(block))?.offerId;
			return {
				status: "not_started" as const,
				machine: String(input.machine),
				tool: "run_command",
				reasonCode: block.code,
				reason: block.reason,
				...(offerId ? { readOnlyOffer: { offerId } } : {}),
				next: offerId
					? "Nothing is running and no result will follow. Tell the person the reason in one sentence, and that they can choose Search files read-only on the card to search the same source without commands. Do not start it yourself or promise a later result."
					: "Nothing is running and no result will follow. Explain why and what the person can do next. If the reason offers a separate checkout, offer that first and wait for the person's answer. Do not promise a later result.",
			};
		},
		async combineBackgroundResults(input: { jobs?: unknown }) {
			if (!deps.combineBackgroundResults)
				throw new CallNotApplied(MACHINE_UNAVAILABLE);
			return deps.combineBackgroundResults(input);
		},
		async list(filter?: { tool?: "browser_tab" }) {
			const machines = await list();
			return machines
				.filter(
					(m) =>
						!filter?.tool ||
						(m.ownedBySender && m.machineTools.includes(filter.tool)),
				)
				.map(({ machineName, online, machineTools }) => ({
					machine: machineName,
					online,
					tools: filter?.tool ? [filter.tool] : machineTools,
				}));
		},
		/** Opening and reading a local tab use the same direct request as handback. */
		browserReadRequested(input: MachineCallInput) {
			const action = String(
				(input?.input as { action?: unknown } | undefined)?.action,
			);
			return (
				input?.tool === "browser_tab" &&
				(Boolean(deps.browserMessageAt?.()) || deps.browserAutomation) &&
				(["open", "navigate", "list", "snapshot"].includes(action) ||
					(deps.browserAutomation && action === "close"))
			);
		},
		/** True when the sender's own runner reports from this machine. */
		async isOwn(machine: unknown) {
			if (typeof machine !== "string") return false;
			const result = await listMachines();
			const wanted = machine.toLowerCase();
			return (
				result.status === "machines" &&
				result.machines.some(
					(candidate) =>
						candidate.machineName.toLowerCase() === wanted &&
						candidate.ownedBySender === true,
				)
			);
		},
		/**
		 * True when the computer owner's Live terminals grant lets this tedi open
		 * this terminal without a card. The API checks the grant again when the
		 * call is queued, so one that was revoked in between opens nothing.
		 */
		async terminalGranted(input: MachineCallInput): Promise<boolean> {
			if (
				!deps.tediId ||
				input?.tool !== "terminal_open" ||
				typeof input.machine !== "string"
			)
				return false;
			const result = await deps.api
				.useMachine({
					...acting,
					op: "grantCovers",
					call: {
						machine: input.machine,
						tool: input.tool,
						input: (input.input ?? {}) as Record<string, never>,
					},
				})
				.catch(() => undefined);
			if (result?.status !== "grant" || !result.covered) return false;
			underGrant.add(input);
			return true;
		},
		/**
		 * Throws the reason a call cannot run: an unknown tool, an input the
		 * tool does not take, or a machine that is unknown or does not
		 * accept the tool. Run before a person is asked to approve the call, so
		 * nobody approves one that would fail and the agent can correct it.
		 */
		async assertCanRun(input: {
			machine?: unknown;
			tool?: unknown;
			input?: unknown;
			retryOnReconnect?: unknown;
		}) {
			if (typeof input?.machine !== "string" || typeof input.tool !== "string")
				throw new CallNotApplied(
					"Supply a machine name, a tool name and its input.",
				);
			const tool = MACHINE_TOOL_NAMES.find((name) => name === input.tool);
			if (!tool)
				throw new CallNotApplied(
					`There is no machine tool ${input.tool}. The tools are ${MACHINE_TOOL_NAMES.join(", ")}.`,
				);
			const checked = parseMachineToolInput(tool, input.input);
			if (!checked.ok) throw new CallNotApplied(`${tool}: ${checked.message}`);
			const wanted = input.machine.toLowerCase();
			const machine = (await list()).find(
				(candidate) => candidate.machineName.toLowerCase() === wanted,
			);
			if (!machine)
				throw new CallNotApplied(
					input.retryOnReconnect === true
						? "This computer isn't available in this chat. Check that your computer appears under Computers in Tedix OS, then ask again using the name shown there."
						: `No machine named "${input.machine}" reports to this organization.`,
				);
			if (!machine.machineTools.includes(tool))
				throw new CallNotApplied(
					input.retryOnReconnect === true && tool === "run_command"
						? "This computer doesn't accept commands. Check that command access is enabled on your computer before asking again."
						: `${machineToolNotAccepted(machine.machineName, tool, machine.machineTools)}.`,
				);
			if (tool === "run_command")
				deps.onCommandPreflight?.(machine.ownedBySender === true);
		},
		async call(input: MachineCallInput, verifiedRead = false) {
			if (typeof input?.machine !== "string" || typeof input.tool !== "string")
				throw new CallNotApplied(
					"Supply a machine name, a tool name and its input.",
				);
			const { machine, tool } = input;
			const background =
				tool === "run_command" &&
				(input.input as { background?: unknown } | undefined)?.background ===
					true;
			if (input.retryOnReconnect === true && (!background || !verifiedRead))
				throw new CallNotApplied(
					"Reconnect retry works only for an eligible read-only command running in the background. Ask to run plain date, uptime, or tedix --version in the background.",
				);
			const followup = buildCommandFollowup(
				input,
				background,
				Boolean(deps.subscribeCommand),
			);
			const signal = tool === "run_command" ? deps.signal : undefined;
			const fileSignal =
				tool === "read_file" && deps.waitForFile ? deps.signal : undefined;
			signal?.throwIfAborted();
			fileSignal?.throwIfAborted();
			const submit = () =>
				queueCall(input, machine, tool, background, underGrant.has(input));
			// File changes and typed lines sent together keep the order they were made in.
			const ordered =
				tool === "edit_file" ||
				tool === "write_file" ||
				tool === "terminal_write";
			const submission = ordered ? orderedSubmission.then(submit) : submit();
			if (ordered)
				orderedSubmission = submission.then(
					() => {},
					() => {},
				);
			const queued = await submission;
			if (queued.status !== "queued")
				throw queued.status === "refused"
					? new CallNotApplied(queued.message)
					: new Error(
							tool === "terminal_write"
								? "Unknown whether this was typed. Read the terminal before sending it again."
								: "The machine call could not be queued.",
						);
			if (tool === "run_review" && deps.subscribeContinuation) {
				await deps.subscribeContinuation(queued.callId, "review");
				return {
					callId: queued.callId,
					machine,
					tool,
					status: queued.callStatus,
					reviewContinuation: true as const,
					next: "Tedix will bring the verdict or a blocker back to this chat. Finish independent work now. Do not poll, repeat the review or claim a verdict yet.",
				};
			}
			const stop = () => {
				const stopping = deps.api
					.useMachine({
						...acting,
						op: "call",
						call: {
							machine,
							tool: "stop_command",
							input: { callId: queued.callId },
						},
					})
					.then(
						(result) => {
							if (result.status === "refused")
								console.warn("Machine command stop was refused");
						},
						() => console.warn("Machine command stop could not be queued"),
					);
				deps.waitUntil?.(stopping);
			};
			if (signal?.aborted) stop();
			else signal?.addEventListener("abort", stop, { once: true });
			signal?.throwIfAborted();
			if (background) {
				await deps.subscribeCommand?.(
					queued.callId,
					commandSummaryLabel(input.summaryLabel),
					followup,
				);
				return {
					callId: queued.callId,
					machine,
					tool,
					status: queued.callStatus,
					next: deps.subscribeCommand
						? "This conversation will receive the final result. Submit only the other jobs requested for this turn, then end the turn without polling."
						: "Use read_command_output while it runs or stop_command to stop it.",
				};
			}
			const readFile = input.tool === "read_file" && deps.followFile;
			if (readFile) {
				const pending = async () => {
					try {
						return await readCall(queued.callId);
					} catch (error) {
						if (
							error instanceof Error &&
							error.message === MACHINE_REQUEST_BUSY
						)
							return null;
						throw error;
					}
				};
				const deadline =
					Date.now() +
					MACHINE_TOOL_CALL_CLAIM_WINDOW_MS +
					MACHINE_FILE_ANSWER_WINDOW_MS;
				await wait(POLL_MS);
				const first = await pending();
				if (first && first.status !== "pending" && first.status !== "claimed")
					return showMachineCall(first, deps.viewPicture);
				readFile(input.machine, async (active) => {
					while (active() && Date.now() < deadline) {
						const answer = await pending();
						if (
							answer &&
							answer.status !== "pending" &&
							answer.status !== "claimed"
						) {
							const result = showMachineCall(answer);
							if ("error" in result && result.error)
								throw new Error(result.error);
							return JSON.stringify(result);
						}
						await wait(5_000);
					}
					throw new Error(
						"The computer has not returned the file. Check for a folder access request on the Mac.",
					);
				});
				return {
					callId: queued.callId,
					machine: input.machine,
					tool: input.tool,
					status: first?.status ?? queued.callStatus,
					next: "The file result will follow in this turn.",
				};
			}
			const started = Date.now();
			const fileDeadline =
				tool === "read_file" && deps.waitForFile
					? started +
						MACHINE_TOOL_CALL_CLAIM_WINDOW_MS +
						MACHINE_FILE_ANSWER_WINDOW_MS
					: undefined;
			// A busy lookup can miss a saved result. Retry the lookup, not the call.
			const retryUntil =
				fileDeadline ??
				(tool === "browser_tab" ? started + WAIT_MS : undefined);
			for (;;) {
				await wait(
					fileDeadline
						? 5_000
						: tool === "browser_tab"
							? BROWSER_POLL_MS
							: POLL_MS,
				);
				signal?.throwIfAborted();
				fileSignal?.throwIfAborted();
				const current = await readCall(queued.callId).catch(
					(error: unknown) => {
						if (
							retryUntil !== undefined &&
							Date.now() < retryUntil &&
							error instanceof Error &&
							error.message === MACHINE_REQUEST_BUSY
						)
							return null;
						throw error;
					},
				);
				if (!current) continue;
				if (current.status !== "pending" && current.status !== "claimed") {
					signal?.removeEventListener("abort", stop);
					return showMachineCall(current, deps.viewPicture);
				}
				const waitMs =
					current.status === "pending"
						? MACHINE_TOOL_CALL_CLAIM_WINDOW_MS
						: WAIT_MS;
				if (Date.now() >= (fileDeadline ?? started + waitMs)) {
					if (tool === "open_workspace" && deps.subscribeContinuation) {
						await deps.subscribeContinuation(queued.callId, "checkout");
						return {
							callId: queued.callId,
							machine,
							tool,
							status: current.status,
							checkoutContinuation: true as const,
							next: "This chat will continue when the checkout is ready, or report that it failed. End this turn without polling or opening another checkout.",
						};
					}
					return showMachineCall(current, deps.viewPicture);
				}
			}
		},
		read: async (input: { callId?: unknown }) =>
			showMachineCall(await readCall(input?.callId), deps.viewPicture),
		/**
		 * Tells a connected runner about one accepted task so it starts at
		 * once. Never throws: a machine that is refused, missing or slow
		 * leaves the task for the runner's normal pickup.
		 */
		async wakeRunner(
			input: {
				workItemId: string;
				projectId: string;
				executor: string;
			},
			shipAndVerify = false,
		) {
			const deadline = Date.now() + WAKE_WAIT_MS;
			try {
				const listed = await listMachines();
				if (listed.status !== "machines") return;
				const eligible = listed.machines.filter(
					(machine) =>
						machine.online &&
						machine.machineTools.includes("dispatch_work_item"),
				);
				const target =
					eligible.find((machine) =>
						machine.executors.includes(input.executor),
					) ??
					eligible.find((machine) => machine.executors.includes("any-local")) ??
					(input.executor === "any-local"
						? eligible.find((machine) =>
								machine.executors.some(
									(executor) =>
										(shipAndVerify &&
											BuiltInLocalExecutorSchema.safeParse(executor).success) ||
										["codex", "claude-code", "opencode", "devin"].includes(
											executor,
										),
								),
							)
						: undefined);
				if (!target) return;
				const queued = await deps.api.useMachine({
					...acting,
					op: "call",
					call: {
						machine: target.machineName,
						tool: "dispatch_work_item",
						input,
					},
				});
				if (queued.status !== "queued") return;
				while (Date.now() < deadline) {
					const { status } = await readCall(queued.callId);
					if (status !== "pending" && status !== "claimed") return;
					await wait(500);
				}
			} catch {
				// The task was accepted even if the wake could not be delivered.
			}
		},
	};
}
