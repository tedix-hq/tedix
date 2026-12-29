import { answerChatTurnWithCodex } from "./codex-chat-turn";
import { MachineToolRequesterSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import { controlMac } from "./machine-mac";
import { desktopBrowser } from "./machine-browser";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	MACHINE_READ_TOOL_NAMES,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { type MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { requestLocalDispatch } from "./lane-dispatch-wake";
import { machineHome, supportsMachineImageRead } from "./lane-machine-home";
import type { MachineCommandContext } from "./lane-machine-workspace-commands";
import { machineWorkspaces } from "./lane-machine-workspaces";
import {
	answerChatTurnWithClaude,
	answerChatTurnWithLocalModel,
	reviewWithClaude,
} from "./machine-chat-turn";
import { readRunnerState } from "./machine-runner-state";
import { machineToolCommands } from "./machine-tool-commands";
import { machineDeploymentTools } from "./machine-tool-deployments";
import { readDesktopNightlyDiff } from "./machine-tool-desktop-nightly";
import { machineFileTools } from "./machine-tool-files";
import { machineRepositoryTools } from "./machine-tool-repository";
import { machineSystemTools } from "./machine-tool-system";
import type { MachineTerminals } from "./machine-terminals";
import { readRunnerDuties } from "./supervise-runner-records";
import { runnersForWork } from "./supervise-runner-schema";

const macRequester = MachineToolRequesterSchema.extend({
	type: MachineToolRequesterSchema.shape.type.extract(["tedi"]),
});
export type MachineToolHandler = (
	input: MachineToolInput,
	context?: MachineCommandContext,
) => Promise<string>;

/** The handler of every machine tool, for one runner's source checkout. */
export function machineToolHandlers(options: {
	/** The runner's own source checkout of the connected repository. */
	checkout: string;
	/** The Tedix settings folder that holds `dispatchers/`. */
	configDir: string;
	organization?: string;
	env?: NodeJS.ProcessEnv;
	/**
	 * Also answer the write tools and read the owner's home folder; only for
	 * `machineWriteMode: "allow"`.
	 */
	write?: boolean;
	approvedFolders?: Readonly<Record<string, string>>;
	/** Live terminals, where this machine supports them. */
	terminals?: MachineTerminals;
	/** The owner's home folder. */
	home?: string;
	fetch?: typeof fetch;
}): Record<(typeof MACHINE_READ_TOOL_NAMES)[number], MachineToolHandler> &
	Partial<Record<StoredMachineToolName, MachineToolHandler>> {
	const { checkout } = options;
	const env = options.env ?? process.env;
	const homeDir = options.home ?? homedir();
	const commands = machineToolCommands(checkout, env);
	const { clean_storage, ...system } = machineSystemTools(
		options.configDir,
		homeDir,
		env,
	);
	const home = machineHome({
		home: homeDir,
		configDir: options.configDir,
	});
	const workspaces = machineWorkspaces({
		checkout,
		configDir: options.configDir,
		mainCommit: commands.mainCommit,
		home: homeDir,
		env: options.env,
		approvedFolders: options.approvedFolders,
	});

	return {
		...(options.write
			? {
					...workspaces.handlers,
					browser_tab: desktopBrowser(options.organization),
					control_mac: async (
						input: MachineToolInput,
						context?: MachineCommandContext,
					) => {
						if (
							!context ||
							!macRequester.safeParse(context.requestedBy).success ||
							typeof input.task !== "string"
						)
							throw Error("A tedi and a Mac task are required.");
						return JSON.stringify(
							await controlMac(input.task, context.signal, homeDir),
						);
					},
					...options.terminals?.handlers(workspaces.location),
					clean_storage,
					run_review: (
						input: MachineToolInput,
						context?: MachineCommandContext,
					) =>
						reviewWithClaude(
							{
								question: String(input.question),
								material: String(input.material),
							},
							{ env, signal: context?.signal },
						),
					list_folder: (input: MachineToolInput) =>
						home.listFolder(String(input.path)),
					...(supportsMachineImageRead
						? {
								read_image: (input: MachineToolInput) =>
									home.readImage(String(input.path)),
							}
						: {}),
				}
			: {}),

		...machineFileTools(commands, home, workspaces, options.write),
		...machineRepositoryTools(commands),
		...machineDeploymentTools(commands, options, env),
		read_desktop_nightly_diff: () =>
			readDesktopNightlyDiff(commands.git, options.fetch),
		...system,

		async dispatch_work_item({ workItemId, projectId, executor }) {
			const duties = readRunnerDuties(options.env ?? process.env);
			const coordinated = runnersForWork(
				duties,
				options.organization!,
				String(projectId),
			)
				.filter((duty) => duty.coordinated)
				.map((duty) => duty.executor);
			if (
				await requestLocalDispatch({
					dispatchersDirectory: join(options.configDir, "dispatchers"),
					duties,
					organization: options.organization!,
					projectId: String(projectId),
					executors:
						executor === "any-local"
							? ["any-local", ...coordinated]
							: [String(executor), "any-local"],
					workItemId: String(workItemId),
				})
			)
				return "Dispatcher notified";
			throw new Error("No matching dispatcher is listening on this machine");
		},

		read_runner_state: (input) =>
			readRunnerState({ configDir: options.configDir, env }, input),

		async run_local_chat_turn(input, context) {
			return answerChatTurnWithLocalModel(
				{
					system: String(input.system),
					prompt: String(input.prompt),
					server: String(input.server),
					model: String(input.model),
				},
				{
					env: options.env,
					signal: context?.signal,
					onText: context?.onChatText,
				},
			);
		},

		async run_codex_chat_turn(input, context) {
			return answerChatTurnWithCodex(
				{
					system: String(input.system),
					prompt: String(input.prompt),
					files: await context?.chatFiles?.(),
				},
				{ env: options.env ?? process.env, signal: context?.signal },
			);
		},

		async run_chat_turn(input, context) {
			return answerChatTurnWithClaude(
				{
					system: String(input.system),
					prompt: String(input.prompt),
					files: await context?.chatFiles?.(),
				},
				{ env: options.env ?? process.env, signal: context?.signal },
			);
		},
	};
}
