import {
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import { MACHINE_TOOL_NAMES } from "@tedix/api-contract/schemas/machine-tool-names";
import { type MachineToolCall } from "@tedix/api-contract/schemas/machine-tool-calls";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	MACHINE_REQUEST_BUSY,
	type WorkspaceMachineInput,
	type WorkspaceMachineResult,
} from "@tedix/api-contract/schemas/workspace-machine";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { WorkspaceScope } from "./env";
import {
	commandSummaryLabel,
	type CommandFollowup,
} from "./workspace-command-summary";

export const MACHINE_UNAVAILABLE =
	"A machine can be used only in a turn that a signed-in person sent themself. It is not available to scheduled turns or to turns a tedi or an app started.";

/** How long a call waits for the machine before it hands back a call id. */
const WAIT_MS = 20_000;
const POLL_MS = 1_500;
/** How long starting a run waits for a runner to take the wake. */
const WAKE_WAIT_MS = 5_000;

export interface MachineService {
	useMachine(input: WorkspaceMachineInput): Promise<WorkspaceMachineResult>;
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
	sourceTurnId?: string;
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
	combineBackgroundResults?: (input: { jobs?: unknown }) => Promise<unknown>;
	waitForFile?: boolean;
	privateRead?: true;
	/** Keep a slow read attached to the turn after its sandbox code finishes. */
	followFile?: (
		machine: string,
		read: (active: () => boolean) => Promise<string>,
	) => void;
}) {
	const wait =
		deps.wait ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const acting = {
		...deps.scope,
		userId: deps.userId,
		...(deps.tediId ? { tediId: deps.tediId } : {}),
	};
	const fenced = (text: string | undefined) =>
		text === undefined ? undefined : wrapUntrustedInput(text, "machine_tool");
	let fileSubmission = Promise.resolve();
	/** What the agent sees for a call: its result once it ended, else its id. */
	const shown = (call: MachineToolCall) =>
		call.status === "pending" || call.status === "claimed"
			? {
					callId: call.callId,
					machine: call.machine,
					tool: call.tool,
					status: call.status,
					next:
						call.status === "pending"
							? "The call is waiting for the computer. Read its result with env.machine.read({ callId })."
							: call.tool === "run_command"
								? "Use read_command_output while it runs, stop_command to stop it, or env.machine.read({ callId }) for its final result."
								: "The machine has not answered yet. Read the result later with env.machine.read({ callId }).",
				}
			: {
					callId: call.callId,
					machine: call.machine,
					tool: call.tool,
					status: call.status,
					queueWaitMs: call.queueWaitMs,
					...(call.result === undefined ? {} : { result: fenced(call.result) }),
					...(call.status === "expired"
						? { error: "No runner on the machine picked the call up in time" }
						: call.error === undefined
							? {}
							: { error: fenced(call.error) }),
				};
	async function readCall(callId: unknown) {
		if (typeof callId !== "string" || !callId)
			throw new Error("Name the call by its callId.");
		const result = await deps.api.useMachine({
			...acting,
			op: "read",
			callId,
			...(deps.privateRead ? { privateRead: deps.privateRead } : {}),
		});
		if (result.status === "call") return result.call;
		throw new Error(
			result.status === "refused"
				? result.message
				: "The machine call could not be read.",
		);
	}
	async function list() {
		const result = await deps.api.useMachine({ ...acting, op: "list" });
		if (result.status === "machines") return result.machines;
		throw new Error(
			result.status === "refused"
				? result.message
				: "The machines could not be listed.",
		);
	}
	return {
		async combineBackgroundResults(input: { jobs?: unknown }) {
			if (!deps.combineBackgroundResults) throw new Error(MACHINE_UNAVAILABLE);
			return deps.combineBackgroundResults(input);
		},
		async list() {
			return (await list()).map(({ machineName, online, machineTools }) => ({
				machine: machineName,
				online,
				tools: machineTools,
			}));
		},
		/** True when the sender's own runner reports from this machine. */
		async isOwn(machine: unknown) {
			if (typeof machine !== "string") return false;
			const result = await deps.api.useMachine({ ...acting, op: "list" });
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
				throw new Error("Supply a machine name, a tool name and its input.");
			const tool = MACHINE_TOOL_NAMES.find((name) => name === input.tool);
			if (!tool)
				throw new Error(
					`There is no machine tool ${input.tool}. The tools are ${MACHINE_TOOL_NAMES.join(", ")}.`,
				);
			const checked = parseMachineToolInput(tool, input.input);
			if (!checked.ok) throw new Error(`${tool}: ${checked.message}`);
			const wanted = input.machine.toLowerCase();
			const machine = (await list()).find(
				(candidate) => candidate.machineName.toLowerCase() === wanted,
			);
			if (!machine)
				throw new Error(
					input.retryOnReconnect === true
						? "This computer isn't available in this chat. Check that your computer appears under Computers in Tedix OS, then ask again using the name shown there."
						: `No machine named "${input.machine}" reports to this organization.`,
				);
			if (!machine.machineTools.includes(tool))
				throw new Error(
					input.retryOnReconnect === true && tool === "run_command"
						? "This computer doesn't accept commands. Check that command access is enabled on your computer before asking again."
						: `${machine.machineName} does not accept ${tool}.`,
				);
			if (tool === "run_command")
				deps.onCommandPreflight?.(machine.ownedBySender === true);
		},
		async call(
			input: {
				machine?: unknown;
				tool?: unknown;
				input?: unknown;
				summaryLabel?: unknown;
				readAfter?: unknown;
				investigate?: unknown;
				retryOnReconnect?: unknown;
			},
			verifiedRead = false,
		) {
			if (typeof input?.machine !== "string" || typeof input.tool !== "string")
				throw new Error("Supply a machine name, a tool name and its input.");
			const { machine, tool } = input;
			const background =
				tool === "run_command" &&
				(input.input as { background?: unknown } | undefined)?.background ===
					true;
			if (input.retryOnReconnect === true && (!background || !verifiedRead))
				throw new Error(
					"Reconnect retry works only for an eligible read-only command running in the background. Ask to run plain date, uptime, or tedix --version in the background.",
				);
			let followup: CommandFollowup | undefined;
			if (input.investigate !== undefined) {
				const command = parseMachineToolInput("run_command", input.input);
				if (
					input.investigate !== true ||
					!background ||
					!deps.subscribeCommand ||
					input.readAfter !== undefined ||
					input.summaryLabel !== undefined ||
					input.retryOnReconnect !== undefined ||
					!command.ok ||
					(!command.input.folder && !command.input.workspace)
				)
					throw new Error(
						"Investigation needs one background discovery command in a named approved folder or checkout, without another follow-up or reconnect retry.",
					);
				const { folder, workspace } = command.input;
				followup = {
					investigate: true,
					...(typeof folder === "string" ? { folder } : {}),
					...(typeof workspace === "string" ? { workspace } : {}),
				};
			}
			if (input.readAfter !== undefined) {
				const pattern = input.readAfter;
				const command = parseMachineToolInput("run_command", input.input);
				if (
					!background ||
					!deps.subscribeCommand ||
					input.summaryLabel !== undefined ||
					!command.ok ||
					typeof pattern !== "string" ||
					pattern.length > 1000 ||
					!pattern
						.split("/")
						.every(
							(part) =>
								part === "*" ||
								(/^[A-Za-z0-9_.-]+$/.test(part) &&
									part !== "." &&
									part !== ".."),
						)
				)
					throw new Error(
						"readAfter takes a relative path pattern (use * for a whole path segment) on one background command outside a combined report.",
					);
				const { folder, workspace } = command.input;
				followup = {
					pathPattern: pattern,
					...(typeof folder === "string" ? { folder } : {}),
					...(typeof workspace === "string" ? { workspace } : {}),
				};
			}
			const signal = tool === "run_command" ? deps.signal : undefined;
			const fileSignal =
				tool === "read_file" && deps.waitForFile ? deps.signal : undefined;
			signal?.throwIfAborted();
			fileSignal?.throwIfAborted();
			const submit = () =>
				deps.api.useMachine({
					...acting,
					op: "call",
					...(deps.privateRead ? { privateRead: deps.privateRead } : {}),
					...(input.investigate === true ? { discovery: true as const } : {}),
					...(tool === "run_command" && deps.conversationId
						? { conversationId: deps.conversationId }
						: {}),
					...(background && deps.sourceTurnId
						? { sourceTurnId: deps.sourceTurnId }
						: {}),
					...(input.retryOnReconnect === true
						? { retryOnReconnect: true as const }
						: {}),
					call: {
						machine,
						tool,
						input: input.input ?? {},
					} as Extract<WorkspaceMachineInput, { op: "call" }>["call"],
				});
			// File changes sent together are queued in the order they were made.
			const fileMutation = tool === "edit_file" || tool === "write_file";
			const submission = fileMutation ? fileSubmission.then(submit) : submit();
			if (fileMutation)
				fileSubmission = submission.then(
					() => {},
					() => {},
				);
			const queued = await submission;
			if (queued.status !== "queued")
				throw new Error(
					queued.status === "refused"
						? queued.message
						: "The machine call could not be queued.",
				);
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
					return shown(first);
				readFile(input.machine, async (active) => {
					while (active() && Date.now() < deadline) {
						const answer = await pending();
						if (
							answer &&
							answer.status !== "pending" &&
							answer.status !== "claimed"
						) {
							const result = shown(answer);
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
			for (;;) {
				await wait(fileDeadline ? 5_000 : POLL_MS);
				signal?.throwIfAborted();
				fileSignal?.throwIfAborted();
				const current = await readCall(queued.callId).catch(
					(error: unknown) => {
						if (
							fileDeadline &&
							Date.now() < fileDeadline &&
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
					return shown(current);
				}
				const waitMs =
					current.status === "pending"
						? MACHINE_TOOL_CALL_CLAIM_WINDOW_MS
						: WAIT_MS;
				if (Date.now() >= (fileDeadline ?? started + waitMs))
					return shown(current);
			}
		},
		read: async (input: { callId?: unknown }) =>
			shown(await readCall(input?.callId)),
		/**
		 * Tells a connected runner about one accepted task so it starts at
		 * once. Never throws: a machine that is refused, missing or slow
		 * leaves the task for the runner's normal pickup.
		 */
		async wakeRunner(input: {
			workItemId: string;
			projectId: string;
			executor: string;
		}) {
			const deadline = Date.now() + WAKE_WAIT_MS;
			try {
				const listed = await deps.api.useMachine({ ...acting, op: "list" });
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
								machine.executors.some((executor) =>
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
