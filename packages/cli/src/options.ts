import { unknownOptionError } from "./unknown-option";
import { DEFAULT_TEDIX_MCP_URL } from "./home-client";
import { INTERACTIVE_OAUTH_SCOPE_PROFILES } from "./oauth-scope-selection";
import {
	type CliOptions,
	defaultConversationId,
	looksLikeUuid,
} from "./shared";
import {
	readNumberOption,
	readPositiveNumberOption,
	requireValue,
} from "./option-values";
import { parseWorkOption, workOptionNames } from "./work-options";
import { parseFlowOption } from "./flow-options";
import { hasFactoryOptions, parseFactoryOption } from "./factory-options";
import { parseAgentOption } from "./agent-options";
import { parsePoppyOption } from "./poppy-options";
import {
	auditOptionNames,
	parseAuditOption,
	validateAuditOptions,
} from "./audit-options";
import { parseMemoryOption } from "./memory-options";

// The local apps/mcp Worker (see docs/engineering/development.md). TedixHomeClient adds
// the app-resolution header for loopback targets; a tunnel is an explicit opt-in.
export const LOCAL_TEDIX_MCP_URL = "http://localhost:3000/mcp";

/** Options every command accepts; shell completion offers them everywhere. */
export const GLOBAL_OPTIONS: readonly string[] = [
	"-h",
	"--help",
	"--map",
	"-v",
	"--version",
	"-p",
	"--prompt",
	"-c",
	"--conversation",
	"--delegate-to-tedi",
	"--work-item",
	"--verify",
	"--require-code-proof",
	"--require-workstation",
	"--idempotency-key",
	"--url",
	"--local",
	"--scope-profile",
	"--offset",
	"--thread",
	"--no-poll",
	"--follow",
	"--no-follow",
	"--once",
	"--no-color",
	"--meta",
	"--approve-destructive",
	"--poll-timeout-ms",
	"--poll-interval-ms",
	"--limit",
	"--artifact-limit",
	"--cursor",
	"--search",
	"--channel",
	"--include-archived",
	"--check",
	"--force",
	"--trace",
	"--events",
	"--artifacts",
	"--workstations",
	"--branch",
	"--harness-version",
	"--condition",
	"--max-turns",
	"--budget-usd",
	"--evaluator",
	"--objective-id",
	"--no-repo-context",
	"--json",
	"-w",
	"--workspace",
	"--all",
	"--organization",
	"--header",
	"--org",
];

const commandOptions: Record<string, string[]> = {
	runner: ["--placement-config", "--routing-config"],
	scheduler: ["--placement-config", "--routing-config"],
	session: ["--session-transcript", "--lane-transcript"],
	usage: ["--period", "--tedi", "--source", "--model"],
	models: ["--provider"],
	output: ["--kind", "--format", "--revision", "--sheet"],
	connections: ["--stale"],
	deck: ["--until"],
	events: ["--yes"],
	roles: ["--yes"],
	tedi: ["--revisions"],
	harness: ["--base"],
	open: ["--print"],
	skill: ["--compare", "--save"],
	flow: ["--file", "--skill", "--params", "--title", "--watch", "--param"],
	factory: [
		"--goal",
		"--owner",
		"--cadence",
		"--every-hours",
		"--output",
		"--output-kind",
		"--template",
		"--slug",
		"--name",
		"--max-proposals",
		"--workspace-id",
		"--dry-run",
	],
	agent: [
		"--agent-key",
		"--display-name",
		"--agent-harness",
		"--agent-harness-version",
		"--model-provider",
		"--model-id",
		"--model-version",
		"--no-handoff-reason",
		"--zero-work-reason",
		"--stale-before",
		"--artifact-ref",
		"--agent-scopes",
	],
	memory: ["--workspace", "--tedi", "-o", "--out"],
	audit: auditOptionNames,
	poppy: [
		"--client-id",
		"--key-file",
		"--client-name",
		"--company",
		"--identity",
		"--surface",
		"--session",
		"--method",
		"--body",
		"--text",
		"--unsigned",
		"--allow-internal",
	],
};

/** Options only one command accepts, on top of {@link GLOBAL_OPTIONS}. */
export function commandOptionNames(command: string): string[] {
	return command === "work"
		? workOptionNames()
		: [...(commandOptions[command] ?? [])];
}

function commentTextOnceError(): Error {
	return new Error(
		"Pass the comment text once: either as positional text or with a single --body, --text or --message",
	);
}

export function parseOptions(argv: string[]): {
	command: string;
	options: CliOptions;
} {
	const args = [...argv];

	const options: CliOptions = {
		conversationId: defaultConversationId(),
		follow: true,
		includeArchived: false,
		inspectView: {},
		json: false,
		noColor: false,
		poll: true,
		pollIntervalMs: 5_000,
		pollTimeoutMs: 120_000,
		repoContext: true,
		requireCodeProof: false,
		requireWorkstation: false,
		url: process.env.TEDIX_MCP_URL?.trim() || DEFAULT_TEDIX_MCP_URL,
		// A TEDIX_MCP_URL env target counts as explicit, so a stored workspace's
		// gateway never silently overrides it.
		urlExplicit: Boolean(process.env.TEDIX_MCP_URL?.trim()),
	};
	// Honor TEDIX_WORKSPACE as the default workspace selector (overridden by -w).
	const wsEnv = process.env.TEDIX_WORKSPACE?.trim();
	if (wsEnv) options.workspace = wsEnv;
	const positional: string[] = [];
	const auditFlags: string[] = [];
	const limitValues: (string | undefined)[] = [];
	let command: string | undefined;
	let commentText: string | undefined;
	let commentTextFlags = 0;

	for (let index = 0; index < args.length; index++) {
		let arg = args[index] ?? "";
		const optionIndex = index;
		// Split only the current option. Its owner must consume the inline value;
		// otherwise a boolean value would silently become command/message text.
		const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
		if (equals >= 0) {
			const value = arg.slice(equals + 1);
			arg = arg.slice(0, equals);
			args.splice(index, 1, arg, value);
		}
		if ((command === undefined || command === "audit") && arg.startsWith("-")) {
			auditFlags.push(arg);
		}
		const consumed =
			((command === "output" && arg === "--kind") ||
			(command === "usage" && arg === "--model") ||
			((arg === "--since" || arg === "--until") && command !== "work")
				? undefined
				: parseWorkOption(args, index, options)) ??
			parseFlowOption(args, index, options) ??
			parseFactoryOption(args, index, options) ??
			parseAgentOption(args, index, options) ??
			(command === "poppy"
				? parsePoppyOption(args, index, options)
				: command === "audit"
					? parseAuditOption(args, index, options)
					: command === "memory"
						? parseMemoryOption(args, index, options)
						: undefined);
		if (consumed !== undefined) {
			if (equals >= 0 && consumed === optionIndex) {
				throw new Error(
					`Unexpected value for ${arg}; check tedix ${command ?? "help"} --help`,
				);
			}
			index = consumed;
			continue;
		}
		switch (arg) {
			case "--format":
			case "--revision":
			case "--sheet": {
				if (command !== "output")
					throw unknownOptionError(
						command ?? "help",
						arg,
						commandOptionNames(command ?? ""),
					);
				const value = requireValue(arg, args[++index]);
				if (arg === "--format") options.outputFormat = value;
				else if (arg === "--sheet") options.outputSheet = value;
				else options.outputRevision = readNumberOption(arg, value);
				break;
			}
			case "--compare":
				if (command !== "skill" || positional[0] !== "revisions") {
					throw new Error("--compare is only valid with skill revisions");
				}
				positional.push(
					arg,
					requireValue(arg, args[++index]),
					requireValue(arg, args[++index]),
				);
				break;
			case "--save":
				if (command !== "skill" || positional[0] !== "artifacts") {
					throw new Error("--save is only valid with skill artifacts");
				}
				options.skillSaveDir = requireValue(arg, args[++index]);
				if (!options.skillSaveDir.trim())
					throw new Error("--save requires a directory");
				break;
			case "--until":
				if (command !== "deck" || positional[0] !== "snooze")
					throw new Error("--until is only valid with deck snooze or audit");
				options.deckUntil = requireValue(arg, args[++index]);
				break;
			case "--period":
				options.usagePeriod = requireValue(arg, args[++index]);
				break;
			case "--stale":
				options.staleAccounts = true;
				break;
			case "--provider":
				if (command !== "models") {
					throw unknownOptionError(command ?? "help", arg, [
						...GLOBAL_OPTIONS,
						...commandOptionNames(command ?? ""),
					]);
				}
				options.modelsProvider = requireValue(arg, args[++index]);
				break;
			case "--tedi":
				options.usageTedi = requireValue(arg, args[++index]);
				break;
			case "--source":
				options.usageSource = requireValue(arg, args[++index]);
				break;
			case "--model":
				options.usageModel = requireValue(arg, args[++index]);
				break;
			case "--body":
			case "--message":
			case "--text": {
				const value = requireValue(arg, args[++index]).trim();
				if (++commentTextFlags > 1) throw commentTextOnceError();
				commentText = value;
				break;
			}
			case "-h":
			case "--help":
				options.help = true;
				break;
			case "--map":
				options.helpMap = true;
				break;
			case "-v":
			case "--version":
				options.version = true;
				break;
			// Fix #3: '--' terminates option parsing; remainder goes to positionals.
			case "--": {
				const remainder = args.slice(index + 1);
				if (!command && remainder.length > 0) command = remainder.shift();
				if (command === "work" && positional[0] === "run")
					options.workCommand = remainder;
				else positional.push(...remainder);
				index = args.length;
				break;
			}
			case "-p":
			case "--prompt":
				// Fix #1: reject next-is-a-flag and missing values.
				options.prompt = requireValue(arg, args[++index]);
				break;
			case "-c":
			case "--conversation":
				options.conversationId = requireValue(arg, args[++index]);
				break;
			case "--delegate-to-tedi":
				options.delegateToTediId = requireValue(arg, args[++index]);
				break;
			case "--work-item":
				options.delegationWorkItemId = requireValue(arg, args[++index]);
				break;
			case "--verify":
				options.verifyCommand = requireValue(arg, args[++index]);
				break;
			case "--require-code-proof":
				options.requireCodeProof = true;
				break;
			case "--require-workstation":
				options.requireWorkstation = true;
				break;
			case "--idempotency-key":
				options.idempotencyKey = requireValue(arg, args[++index]);
				break;
			case "--url":
				options.url = requireValue(arg, args[++index]);
				options.urlExplicit = true;
				break;
			case "--local":
				options.url =
					process.env.TEDIX_LOCAL_MCP_URL?.trim() || LOCAL_TEDIX_MCP_URL;
				options.urlExplicit = true;
				break;
			case "--scope-profile": {
				const profile = requireValue(arg, args[++index]);
				if (
					!INTERACTIVE_OAUTH_SCOPE_PROFILES.includes(
						profile as (typeof INTERACTIVE_OAUTH_SCOPE_PROFILES)[number],
					)
				) {
					throw new Error(
						"--scope-profile must be read, member, admin, or platform-admin",
					);
				}
				options.oauthScopeProfile =
					profile as (typeof INTERACTIVE_OAUTH_SCOPE_PROFILES)[number];
				break;
			}
			case "--offset":
				options.offset = requireValue(arg, args[++index]);
				break;
			case "--thread":
				options.thread = requireValue(arg, args[++index]);
				break;
			case "--no-poll":
				options.poll = false;
				break;
			case "--follow":
				options.follow = true;
				options.followExplicit = true;
				break;
			case "--no-follow":
			case "--once":
				options.follow = false;
				options.followExplicit = true;
				break;
			case "--no-color":
				options.noColor = true;
				break;
			case "--meta":
				options.codeMetadata = true;
				break;
			case "--approve-destructive":
				options.codeDestructiveApprovalReason = requireValue(
					arg,
					args[++index],
				);
				break;
			case "--poll-timeout-ms":
				options.pollTimeoutMs = readNumberOption(arg, args[++index]);
				break;
			case "--poll-interval-ms": {
				const intervalMs = readNumberOption(arg, args[++index]);
				if (intervalMs < 250) {
					throw new Error("--poll-interval-ms must be at least 250");
				}
				options.pollIntervalMs = intervalMs;
				break;
			}
			case "--limit":
				limitValues.push(args[++index]);
				break;
			case "--artifact-limit":
				options.artifactLimit = readNumberOption(arg, args[++index]);
				break;
			case "--cursor":
				options.cursor = requireValue(arg, args[++index]);
				break;
			case "--search":
				options.search = requireValue(arg, args[++index]);
				break;
			case "--channel":
				options.channel = requireValue(arg, args[++index]);
				break;
			case "--include-archived":
				options.includeArchived = true;
				break;
			case "--check":
				options.updateCheck = true;
				break;
			case "--yes":
				if (!commandOptions[command ?? ""]?.includes("--yes")) {
					throw unknownOptionError(command ?? "chat", arg, [
						...GLOBAL_OPTIONS,
						...commandOptionNames(command ?? "chat"),
					]);
				}
				options.yes = true;
				break;
			case "--base":
				if (command !== "harness") {
					throw unknownOptionError(command ?? "chat", arg, [
						...GLOBAL_OPTIONS,
						...commandOptionNames(command ?? "chat"),
					]);
				}
				options.harnessBase = requireValue(arg, args[++index]);
				break;
			case "--print":
				if (command !== "open") {
					throw unknownOptionError(command ?? "chat", arg, [
						...GLOBAL_OPTIONS,
						...commandOptionNames(command ?? "chat"),
					]);
				}
				options.print = true;
				break;
			case "--force":
				options.updateForce = true;
				break;
			case "--trace":
				options.inspectView = { ...options.inspectView, trace: true };
				break;
			case "--events":
				if (
					command === "events" &&
					positional[0] === "webhook" &&
					positional[1] === "set"
				)
					(options.webhookEvents ??= []).push(requireValue(arg, args[++index]));
				else if (command === "events")
					throw new Error("--events is only valid with events webhook set");
				else options.inspectView = { ...options.inspectView, events: true };
				break;
			case "--artifacts":
				options.inspectView = { ...options.inspectView, artifacts: true };
				break;
			case "--workstations":
				options.inspectView = { ...options.inspectView, workstations: true };
				break;
			case "--branch":
				options.inspectView = {
					...options.inspectView,
					branch: requireValue(arg, args[++index]),
				};
				break;
			case "--harness-version":
				options.harnessVersionId = requireValue(arg, args[++index]);
				break;
			case "--condition":
				options.goalCondition = requireValue(arg, args[++index]);
				break;
			case "--max-turns":
				options.goalMaxTurns = readNumberOption(arg, args[++index]);
				break;
			case "--budget-usd":
				options.goalBudgetUsd = readPositiveNumberOption(arg, args[++index]);
				break;
			case "--evaluator": {
				const evaluator = requireValue(arg, args[++index]);
				if (
					evaluator !== "adversarial" &&
					evaluator !== "deterministic" &&
					evaluator !== "work_items"
				) {
					throw new Error(
						"--evaluator must be adversarial, deterministic, or work_items",
					);
				}
				options.goalEvaluator = evaluator;
				break;
			}
			case "--objective-id":
				options.goalObjectiveId = requireValue(arg, args[++index]);
				break;
			case "--no-repo-context":
				options.repoContext = false;
				break;
			case "--json":
				options.json = true;
				break;
			case "--revisions":
				options.tediMemoryRevisions = true;
				break;
			case "-w":
				options.workspace = requireValue(arg, args[++index]);
				break;
			case "--workspace": {
				const value = requireValue(arg, args[++index]);
				// For output commands this flag selects the resource, while -w selects the login profile.
				if (command === "output") options.outputWorkspaceId = value;
				else options.workspace = value;
				break;
			}
			case "--kind":
				options.outputKind = requireValue(arg, args[++index]);
				break;
			case "--all":
				// `tedix logout --all` clears every stored workspace.
				options.all = true;
				break;
			case "--organization":
				options.organization = requireValue(arg, args[++index]);
				break;
			case "--header":
				(options.mcpHeader ??= []).push(requireValue(arg, args[++index]));
				break;
			case "--org":
				// Tenant/org selector for `tedix login`; read directly from argv via
				// readOrgFlag. Fix #1: consume its value guarded by requireValue.
				requireValue(arg, args[++index]);
				break;
			default:
				if (arg?.startsWith("-")) {
					const name = command ?? "chat";
					const candidates = [...GLOBAL_OPTIONS, ...commandOptionNames(name)];
					throw unknownOptionError(name, arg, candidates);
				}
				if (arg && !command) command = arg;
				else if (arg) positional.push(arg);
		}
		if (equals >= 0 && index === optionIndex) {
			throw new Error(
				`Unexpected value for ${arg}; check tedix ${command ?? "help"} --help`,
			);
		}
	}

	for (const value of limitValues) {
		if (command === "members") {
			const raw = value?.trim() ?? "";
			options.limit = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
		} else {
			options.limit = readNumberOption("--limit", value);
		}
	}

	if (command === "audit" && !options.help && !options.version) {
		validateAuditOptions(positional[0], auditFlags);
	}

	if (
		(options.workEditComment !== undefined ||
			options.workDeleteComment !== undefined) &&
		(command !== "work" || positional[0] !== "comment")
	) {
		throw new Error("--edit and --delete are only valid with work comment");
	}

	if (
		(options.whoPaths !== undefined || options.whoHours !== undefined) &&
		command !== "who"
	) {
		throw new Error("--paths and --hours are only valid with who");
	}
	if (options.whoHours !== undefined) {
		readPositiveNumberOption("--hours", options.whoHours);
	}

	if (commentText !== undefined) {
		if (
			command !== "work" ||
			(positional[0] !== "comment" && positional[0] !== "message")
		) {
			throw new Error(
				"--body, --message and --text are only valid with work comment and work message",
			);
		}
		if (positional.length > 2) throw commentTextOnceError();
		// Normalize aliases to the positional form consumed by the Work dispatcher.
		if (commentText) positional.splice(2, positional.length, commentText);
	}

	if (!options.prompt && positional.length > 0) {
		options.prompt = positional.join(" ");
		options.positionals = positional;
	}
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
	return { command: parsedCommand, options };
}
