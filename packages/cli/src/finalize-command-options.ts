import { hasFactoryOptions } from "./factory-options";
import { commandOptionNames } from "./option-definitions";
import { type CliOptions, looksLikeUuid } from "./shared";

export function finalizeCommandOptions(
	command: string | undefined,
	positional: readonly string[],
	options: CliOptions,
	argv: readonly string[],
): string {
	const parsedCommand = command ?? "chat";
	if (
		options.staleAccounts &&
		(parsedCommand !== "connections" || positional[0] !== "accounts")
	) {
		throw new Error("--stale is only valid with connections accounts");
	}
	if (
		options.tediMemoryRevisions &&
		(!commandOptionNames(parsedCommand).includes("--revisions") ||
			positional[1] !== "memory")
	) {
		throw new Error("--revisions is only valid with tedi <slug|id> memory");
	}
	if (
		parsedCommand !== "usage" &&
		!(
			parsedCommand === "apps" &&
			options.usagePeriod !== undefined &&
			[options.usageTedi, options.usageSource, options.usageModel].every(
				(value) => value === undefined,
			)
		) &&
		[
			options.usagePeriod,
			options.usageTedi,
			options.usageSource,
			options.usageModel,
		].some((value) => value !== undefined)
	) {
		throw new Error(
			"--period, --tedi, --source and --model are only valid with usage",
		);
	}
	options.commandExplicit = Boolean(command);
	if (
		parsedCommand !== "code" &&
		(options.codeMetadata || options.codeDestructiveApprovalReason)
	) {
		throw new Error(
			"--meta and --approve-destructive are only valid with code",
		);
	}
	// `--owner` is shared: the factory owner, or `work create`'s accountable owner.
	if (parsedCommand === "work" && options.factoryOwner !== undefined) {
		options.workOwner = options.factoryOwner;
		delete options.factoryOwner;
	}
	if (parsedCommand !== "factory" && hasFactoryOptions(options)) {
		throw new Error(
			"--goal, --owner, --cadence, --every-hours, --output, --output-kind, --template, --slug, --name, --max-proposals, --workspace-id and --dry-run are only valid with factory",
		);
	}
	if (parsedCommand !== "mcp" && options.mcpHeader) {
		throw new Error("--header is only valid with mcp call");
	}
	if (
		parsedCommand !== "update" &&
		parsedCommand !== "threads" &&
		(options.updateCheck || options.updateForce)
	) {
		throw new Error("--check and --force are only valid with update");
	}
	if (parsedCommand === "threads" && options.updateCheck) {
		throw new Error("--check is only valid with update");
	}
	// The shared flow parser reads `--watch [seconds]`; for status it is the
	// refresh interval.
	if (parsedCommand === "status" && options.flowWatch !== undefined) {
		const at = argv.indexOf("--watch");
		const bare =
			at >= 0 && (argv[at + 1] === undefined || argv[at + 1]?.startsWith("-"));
		options.watchIntervalMs = bare ? 5_000 : options.flowWatch * 1000;
		delete options.flowWatch;
		if (options.followExplicit)
			throw new Error(
				"--watch cannot be combined with --follow, --no-follow or --once; status --watch already refreshes until Ctrl-C",
			);
	}
	if (parsedCommand !== "help" && options.helpMap) {
		throw new Error("--map is only valid with help");
	}
	if (options.delegationWorkItemId) {
		if (!options.delegateToTediId) {
			throw new Error("--work-item requires --delegate-to-tedi");
		}
		if (!looksLikeUuid(options.delegationWorkItemId)) {
			throw new Error("--work-item requires a Work Item UUID");
		}
	}
	if (options.verifyCommand !== undefined) {
		const trimmed = options.verifyCommand.trim();
		if (!trimmed) throw new Error("--verify requires a non-empty command");
		if (trimmed.length > 500) {
			throw new Error("--verify accepts at most 500 characters");
		}
		if (!options.delegateToTediId) {
			throw new Error("--verify requires --delegate-to-tedi");
		}
		options.verifyCommand = trimmed;
	}
	return parsedCommand;
}
