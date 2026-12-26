import { relative, isAbsolute } from "node:path";
import {
	type AgentSessionLesson,
	GetAgentSessionLessonsResultSchema,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import {
	briefRepository,
	lessonMatches,
	renderRecall,
} from "@tedix/context-core/situational-recall";
import { fileGatewayCooldown } from "../gateway-cooldown";
import { harnessOf } from "./agent-status-session";
import { readCache, readRecallCache, writeCache } from "./context-cache";
import { claimLessons } from "./context-delivery";
import { PROFILE } from "./hook-identifiers";
import { hostEvent, insideRoot, type HookDeps } from "./hook-io";
import { selectPromptLessons } from "./lesson-selection";
import { repoSlug } from "./prompt-context-boundary";

/** A message to an agent, or an action it is about to take. */
type Situation = { text: string } | { paths: string[]; command?: string };

/** No path, command or brief text leaves the local matcher. */
export async function recallForSituation(
	deps: HookDeps,
	situation: Situation,
	options: {
		harness?: string;
		scope?: string[];
		expectedOrganizationId?: string;
	} = {},
): Promise<AgentSessionLesson[]> {
	const { event, session } = hostEvent(deps.stdin, deps.env, 1_048_576);
	const harness = options.harness ?? harnessOf(event, deps.env);
	const binding = await deps.read(
		[
			"setup",
			"agents",
			"context",
			"show",
			"--json",
			"--allow-default",
			...(session ? ["--session", session] : []),
		],
		2000,
		undefined,
		{ cwd: deps.cwd },
	);
	if (
		binding.status !== "bound" ||
		(binding.contextSessionId && binding.contextSessionId !== session)
	)
		throw new Error("Recall context unavailable");
	if (
		binding.contextSource !== "default" &&
		!insideRoot(binding.root, deps.cwd)
	)
		throw new Error("Recall context unavailable");
	if (!PROFILE.test(String(binding.workspace ?? "")))
		throw new Error("Recall context unavailable");
	if (
		deps.env.TEDIX_WORKSPACE &&
		deps.env.TEDIX_WORKSPACE !== binding.workspace
	)
		throw new Error("Recall context unavailable");
	const command = options.scope ?? [
		"-w",
		binding.workspace,
		...(binding.organization ? ["--organization", binding.organization] : []),
	];
	const selectedOrg = command[command.indexOf("--organization") + 1];
	if (
		command.includes("--organization") &&
		selectedOrg !== (binding.organization ?? binding.org)
	)
		throw new Error("Recall context unavailable");
	const auth = await deps.read([...command, "auth", "status", "--json"], 3000);
	if (auth.workspace !== binding.workspace || auth.mcpUrl !== binding.mcpUrl)
		throw new Error("Recall context unavailable");
	const external = String(auth.wouldUse ?? "").startsWith("external-agent:");
	if (external) {
		if (
			!auth.externalAgent?.configured ||
			auth.externalAgent.mcpUrl !== binding.mcpUrl ||
			!auth.externalAgent.organizationId
		)
			throw new Error("Recall context unavailable");
		if (
			binding.credentialOrganizationId &&
			binding.credentialOrganizationId !== auth.externalAgent.organizationId
		)
			throw new Error("Recall context unavailable");
	} else {
		if (auth.wouldUse !== "stored-login")
			throw new Error("Recall context unavailable");
		if (
			binding.organization &&
			!binding.scopeRoutingHint &&
			!auth.storedLogin?.accessToken?.selectedOrganizations?.includes(
				binding.organization,
			)
		)
			throw new Error("Recall context unavailable");
		if (!binding.organization && auth.storedLogin?.org !== binding.org)
			throw new Error("Recall context unavailable");
	}
	const repo =
		repoSlug(binding.origin) ??
		("text" in situation ? briefRepository(situation.text) : undefined);
	const principal = external
		? auth.externalAgent.principalId
		: auth.storedLogin?.loginId;
	if (!principal) throw new Error("Recall principal unavailable");
	const key = JSON.stringify([
		command,
		binding.mcpUrl,
		auth.wouldUse,
		principal,
		binding.org,
		binding.credentialOrganizationId,
		external ? auth.externalAgent.organizationId : undefined,
		options.expectedOrganizationId,
		harness,
		repo,
		"text" in situation,
	]);
	const now = deps.now ?? (() => new Date());
	// A live read now would only queue behind the machine-wide gateway cooldown.
	const coolingDown =
		fileGatewayCooldown(
			deps.env.TEDIX_CONFIG_DIR
				? { configDir: deps.env.TEDIX_CONFIG_DIR }
				: undefined,
		).read(String(binding.mcpUrl)) > now().getTime();
	const catalog = await readRecallCache(
		deps.env,
		key,
		async () => {
			const result = GetAgentSessionLessonsResultSchema.parse(
				await deps.read(
					[
						...command,
						"code",
						`async () => { const all = await tedis.get_agent_session_lessons(${codeModeLiteral({ harness, repo, catalog: true })}); return ${
							// Only triggers match an action, and few lessons have any. The
							// whole list arrives in pages that take more than five seconds.
							"text" in situation
								? "all"
								: "{ ...all, lessons: all.lessons.filter((l) => l.triggers) }"
						}; }`,
					],
					"text" in situation ? 9000 : 5000,
				),
			);
			if (
				(binding.credentialOrganizationId &&
					result.organizationId !== binding.credentialOrganizationId) ||
				(options.expectedOrganizationId &&
					result.organizationId !== options.expectedOrganizationId)
			)
				throw new Error("Recall organization differs from dispatch");
			return result;
		},
		now,
		{ cacheOnly: coolingDown },
	);
	const parsed = GetAgentSessionLessonsResultSchema.parse(catalog);
	if (
		binding.credentialOrganizationId &&
		parsed.organizationId !== binding.credentialOrganizationId
	)
		throw new Error("Recall context unavailable");
	if (
		options.expectedOrganizationId &&
		parsed.organizationId !== options.expectedOrganizationId
	)
		throw new Error("Recall organization differs from dispatch");
	if ("text" in situation)
		return (
			await selectPromptLessons(parsed.lessons, { prompt: situation.text })
		).lessons;
	const paths = situation.paths
		.map((p) => (isAbsolute(p) ? relative(binding.root ?? deps.cwd, p) : p))
		.filter((p) => p !== ".." && !p.startsWith("../"));
	const place = { repo, organization: parsed.organizationId };
	// An action is the files it changes and the command it runs. Paths and
	// words that only occur inside a command, as in a search, are neither.
	return parsed.lessons.filter(({ triggers }) => {
		if (!triggers) return false;
		const { pathGlobs, commands, repos, organizations } = triggers;
		return (
			lessonMatches({ pathGlobs, repos, organizations }, { ...place, paths }) ||
			lessonMatches(
				{ commands, repos, organizations },
				{ ...place, command: situation.command },
			)
		);
	});
}
/** Shell commands that only look around: `ls`, `git status`, `grep … | head`. */
const LOOK_ONLY =
	/^(?:cd|ls|pwd|cat|head|tail|wc|grep|rg|echo|which|tree|stat|file|du|sort|uniq|cut|tr|jq|sed -n|git (?:status|log|diff|show|branch|rev-parse|ls-files|grep|blame))(?:\s|$)/;
function lookOnlyCommand(command: string | undefined): boolean {
	if (!command?.trim() || /[`$<>]|\n/.test(command)) return false;
	return command
		.split(/\|\|?|&&|;/)
		.map((part) => part.trim())
		.every((part) => LOOK_ONLY.test(part));
}

/** PreToolUse is advisory: stdout contains context only; no permission decision. */
export async function runSituationalRecall(deps: HookDeps): Promise<void> {
	try {
		const { event, session } = hostEvent(deps.stdin, deps.env, 1_048_576);
		const input = event.tool_input ?? {};
		const tool = String(event.tool_name ?? "");
		if (
			!/(?:^|__)(?:Edit|Write|Bash|apply_patch|exec_command|shell_command|shell)$/i.test(
				tool,
			)
		)
			return;
		const paths: string[] = [];
		if (typeof input.file_path === "string") paths.push(input.file_path);
		if (typeof input.path === "string") paths.push(input.path);
		const patch =
			typeof input.patch === "string"
				? input.patch
				: typeof input.input === "string"
					? input.input
					: typeof input.command === "string"
						? input.command
						: "";
		for (const match of patch.matchAll(
			/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm,
		))
			paths.push(match[1]!);
		const command =
			typeof input.command === "string"
				? input.command
				: typeof input.cmd === "string"
					? input.cmd
					: undefined;
		if (!paths.length && lookOnlyCommand(command)) return;
		const now = deps.now ?? (() => new Date());
		// A subagent shares its parent's chat id but not its context.
		const chat =
			session && typeof event.agent_id === "string"
				? `${session}:${event.agent_id}`
				: session;
		// The same session repeating the same situation (a re-run test, a second
		// edit to one file) already has its answer; read nothing again.
		const last = chat
			? JSON.stringify([
					chat,
					deps.cwd,
					[...new Set(paths)].sort(),
					command?.trim().replace(/\s+/g, " "),
				])
			: undefined;
		const cacheKey = `session:${chat}`;
		if (
			last &&
			readCache(deps.env, "recall-last", cacheKey, now())?.value.situation ===
				last
		)
			return;
		const fitting = await recallForSituation(deps, { paths, command });
		if (last)
			writeCache(deps.env, "recall-last", cacheKey, { situation: last }, now());
		const fresh = chat
			? claimLessons(
					deps.env,
					chat,
					fitting.map(({ id }) => id),
				)
			: fitting.map(({ id }) => id);
		const context = renderRecall(
			fitting.filter(({ id }) => fresh.includes(id)),
		);
		if (context)
			deps.write(
				JSON.stringify({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						additionalContext: context,
					},
				}),
			);
	} catch {
		/* A cache, network or parsing fault never blocks the action. */
	}
}
