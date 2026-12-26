#!/usr/bin/env bun
import { type CliOptions, LEASE_WORKER_ENV } from "./shared";
import { SEED_JOB_ENV } from "./lane-dependency-seed-job";
import {
	LOCAL_COMMANDS,
	localCommandArgs,
	rejectUnsupportedJson,
	withoutJsonFlag,
} from "./cli-entry-options";
import { workErrorDetails, workErrorReason } from "./work-error";
import { WORK_VERB_HELP } from "./work-help";

function improveCliErrorMessage(message: string): string {
	if (message.includes("tenant_mismatch")) {
		return `${message}\n\nAuth tenant mismatch: run \`tedix auth status --json\` to inspect the selected organization and credential. Select the matching workspace profile with \`-w <workspace>\`, or run \`tedix login\` to authorize the intended organization.`;
	}
	return message;
}

function errorArgs(argv: string[]) {
	const separator = argv.indexOf("--");
	const flags = separator < 0 ? argv : argv.slice(0, separator);
	const json = flags.includes("--json") || flags.includes("--json=true");
	const commands = flags.filter(
		(arg, index) =>
			!arg.startsWith("-") &&
			!["-w", "--workspace", "--organization"].includes(flags[index - 1] ?? ""),
	);
	return { json, commands };
}

export function formatCliError(
	argv: string[],
	message: string,
	error?: unknown,
): string {
	const { json, commands } = errorArgs(argv);
	if (commands[0] === "work") {
		const id = /^[0-9a-f-]{36}$/i.test(commands[2] ?? "")
			? commands[2]
			: undefined;
		const reason = workErrorReason(error);
		const details = workErrorDetails({ message, reason }, id);
		// A command line the CLI refused itself: that verb's help is the next step.
		const verb = commands[1] ?? "";
		if (!reason && Object.hasOwn(WORK_VERB_HELP, verb))
			details.nextCommands = [`tedix work ${verb} --help`];
		if (json) return JSON.stringify({ error: details, ...details });
		return `[${details.reason}] ${message}\n${details.nextCommands.map((command) => `Next: ${command}`).join("\n")}`;
	}
	return json ? JSON.stringify({ error: message }) : message;
}

/** `work --json` failures print on stdout, like the server rejections `work` reports itself. */
export function printCliError(
	argv: string[],
	message: string,
	error?: unknown,
	out: Pick<Console, "log" | "error"> = console,
): void {
	const { json, commands } = errorArgs(argv);
	const text = formatCliError(argv, message, error);
	if (json && commands[0] === "work") out.log(text);
	else out.error(text);
}

async function main() {
	if (process.env[SEED_JOB_ENV] === "1") {
		delete process.env[SEED_JOB_ENV];
		const { serveDependencySeedJob } =
			await import("./lane-dependency-seed-job");
		await serveDependencySeedJob(process.argv.slice(2));
		return;
	}
	if (process.send && process.env[LEASE_WORKER_ENV] === "1") {
		delete process.env[LEASE_WORKER_ENV];
		const { runLaneLeaseWorker } = await import("./lane-lease-worker");
		runLaneLeaseWorker(process.argv.slice(2));
		return;
	}
	let commandIndex = 2;
	while (
		["-w", "--workspace", "--organization"].includes(
			process.argv[commandIndex] ?? "",
		)
	)
		commandIndex += 2;
	const group = process.argv[commandIndex];
	if (
		group === "lane" ||
		group === "runner" ||
		group === "session" ||
		group === "scheduler"
	) {
		const { runWorkCommandGroup } = await import("./lane");
		const laneArgs = [
			...process.argv.slice(2, commandIndex),
			...process.argv.slice(commandIndex + 1),
		];
		const separator = laneArgs.indexOf("--");
		const flags = separator < 0 ? laneArgs : laneArgs.slice(0, separator);
		process.exitCode = await runWorkCommandGroup(withoutJsonFlag(laneArgs), {
			group,
			json: flags.includes("--json"),
		});
		return;
	}
	if (process.argv[commandIndex] === "commit-handoff") {
		const { runCommitHandoff } = await import("./commit-handoff");
		process.exitCode = await runCommitHandoff([
			...process.argv.slice(commandIndex + 1),
			...process.argv.slice(2, commandIndex),
		]);
		return;
	}
	// Installation lifecycle commands are local and never resolve gateway auth.
	const argv = localCommandArgs(process.argv.slice(2));
	const localCommand = argv[0];
	const hostAction =
		localCommand === "host-agent"
			? withoutJsonFlag(argv.slice(1))[0]
			: undefined;
	const separator = argv.indexOf("--");
	const flags = separator < 0 ? argv : argv.slice(0, separator);
	if (
		await rejectUnsupportedJson(
			localCommand ?? "",
			flags.includes("--json"),
			(localCommand === "host-agent" &&
				hostAction !== "activity" &&
				hostAction !== "runners") ||
				(localCommand === "setup" &&
					!(
						argv[1] === "agents" &&
						(argv[2] === "context" ||
							flags.includes("--status") ||
							flags.includes("--sign-ins"))
					)),
		)
	)
		return;
	if (localCommand === "setup" || localCommand === "dev") {
		const { runLocalInstallation } = await import("./local-installation");
		process.exitCode = await runLocalInstallation(localCommand, argv.slice(1));
		return;
	}
	// Agent-host hooks write one JSON line to stdout and must stay silent otherwise.
	if (localCommand === "hooks") {
		const { runHooksCommand } = await import("./hooks/command");
		process.exitCode = await runHooksCommand(withoutJsonFlag(argv.slice(1)));
		return;
	}
	if (localCommand === "host-agent" && hostAction !== "activity") {
		const { runHostAgentCommand } = await import("./supervise-command");
		process.exitCode = await runHostAgentCommand(argv.slice(1));
		return;
	}
	if (localCommand === "storage") {
		const { runStorageCommand } = await import("./storage");
		process.exitCode = await runStorageCommand(argv.slice(1));
		return;
	}
	// Local extraction; each organization call runs as its own `tedix code` child.
	if (localCommand === "learn") {
		const learnArgs = withoutJsonFlag(argv.slice(1));
		if (
			flags.includes("--json") &&
			(!learnArgs[0] || ["--help", "-h", "help"].includes(learnArgs[0]))
		) {
			const { machineHelp } = await import("./command-help");
			console.log(JSON.stringify(machineHelp("learn")));
			return;
		}
		const { runLearnCommand } = await import("./learn-command");
		process.exitCode = await runLearnCommand(argv.slice(1));
		return;
	}
	const { runGatewayCommand } = await import("./cli-main");
	await runGatewayCommand();
}

if (import.meta.main) {
	// Parsing can fail before options exist; literal arguments cannot choose output.
	const argv = process.argv.slice(2);
	main().catch(async (error) => {
		const { errorText } = await import("./format-trace-inspect");
		const rawMessage = errorText(error);
		const message = rawMessage.includes('"organization_target_invalid"')
			? (await import("./organization-target")).cliTargetError(
					"The gateway rejected the requested organization.",
				).message
			: improveCliErrorMessage(rawMessage);
		printCliError(argv, message, error);
		process.exit(1);
	});
}
