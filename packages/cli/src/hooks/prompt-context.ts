/**
 * Read shared context and rank approved lessons locally before a prompt.
 * Never send or store prompt text.
 *
 * Every bound chat also receives the organization's approved team lessons
 * (`tedis.get_agent_session_lessons`): org-wide ones plus the signed-in user's
 * own personal ones, filtered to this repository and host and ranked against
 * the prompt, folder and selected Work title. A chat on any profile of
 * the organization gets them.
 *
 * The chat's id goes with the lessons read: the server records which lessons
 * reached this chat, and a stable 10% of chats (by that id) are a holdout that
 * receives no learned lessons, so their effect on repeated corrections can be
 * measured (`get_lesson_effectiveness`).
 *
 * Outside any Git repository (any folder, non-coding work too) the chat gets
 * the same lessons for the default organization with no repository, plus the
 * working-preferences document selected for that profile and organization,
 * when the profile resolves to exactly one organization (TEDIX_ORGANIZATION,
 * the saved set-default-organization choice while still selected, or the
 * profile's only one). Several possible organizations and none chosen: nothing is read.
 * Directory bindings, this chat's Work and successful recent calls select
 * scope before repository or default-organization fallback.
 *
 * With decision capture enabled, while the chat has a question on file, it
 * hands the session every answer the user gave in Tedix OS to its questions
 * and not yet delivered, and records them delivered. This is how Codex, which has no background rewake,
 * receives OS answers. Tedi-drafted replies never reach the session from here; they are
 * reviewed and accepted only in Tedix OS.
 *
 * A lead session that registered delegations (`tedix work delegate`) also sees
 * one line per open one, newest first, re-read from the board each turn. Over
 * budget they go after the lessons beyond the top six and before any document
 * text; only that session sees them.
 */
import type { AgentSessionLesson } from "@tedix/api-contract/schemas/agent-session-lessons";
import { forgetDelegations, readDelegations } from "../delegation-ledger";
import { fileGatewayCooldown } from "../gateway-cooldown";
import { harnessOf } from "./agent-status-session";
import { readCache, readRecallCache, writeCache } from "./context-cache";
import {
	claimLessons,
	contextHash,
	deliveryHashes,
	readDelivery,
	readShownLessons,
	writeDelivery,
	type ContextDelivery,
} from "./context-delivery";
import { repositoryName } from "./decision-capture-calls";
import { captureStatePath, peek, questionPath } from "./decision-capture-state";
import { type HookDeps, hookTrace, hostEvent } from "./hook-io";
import { type JsonObject, isObject } from "./hook-json";
import { selectPromptLessons, type LessonSelection } from "./lesson-selection";
import {
	DELEGATION_LIMIT,
	gatewayCode,
	LESSON_BYTES,
	type LessonsQuery,
	repoSlug,
	resolvePromptCredentials,
} from "./prompt-context-boundary";
import {
	boundedContext,
	type DeliveredSources,
	HOOK_BYTES,
	render,
	TRUNCATION_NOTE,
} from "./prompt-context-render";
import {
	captureContext,
	settledDelegationIds,
} from "./prompt-context-requests";

const EVENT_LIMIT = 1_048_576;
/**
 * The gateway read runs beside the organization probe and the answer reads,
 * so the hook lasts about as long as this one call (target: p95 under 5s; the
 * plugin's hook timeout is 30s). An unavailable source is omitted.
 */
const GATEWAY_MS = 6500;
const UNAVAILABLE =
	"Tedix shared context unavailable: no current shared decision, Work update or team lesson was read. Do not reuse an older briefing as current; verify through the CLI before relying on it. No execution authority changed.";

export async function runPromptContext(deps: HookDeps): Promise<void> {
	const { env, read } = deps;
	const budget = HOOK_BYTES;
	const send = (message: string) =>
		deps.write(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "UserPromptSubmit",
					additionalContext: boundedContext(message, budget),
				},
			}),
		);
	if (
		!["", "1", "true", "yes"].includes(
			(env.TEDIX_PLUGIN_PREFLIGHT ?? "").toLowerCase(),
		)
	)
		return;
	const trace = hookTrace(env, "prompt-context");
	const startedAt = Date.now();
	const now = (deps.now ?? (() => new Date()))();
	try {
		// Prompt text is used only for local ranking; gateway inputs contain identifiers.
		const { event, session } = hostEvent(deps.stdin, env, EVENT_LIMIT);
		// Codex is told apart by its event's turn_id, or its environment.
		const harness = harnessOf(event, env);
		const contextCommand = [
			"setup",
			"agents",
			"context",
			"show",
			"--json",
			"--allow-default",
		];
		if (session) contextCommand.push("--session", session);
		const binding = await trace("context", read(contextCommand, 2000));
		if (binding.contextSessionId && binding.contextSessionId !== session)
			throw new Error("resolved chat mismatch");
		if (binding.status === "unbound") return;
		if (binding.status !== "bound") throw new Error("invalid binding");
		// No bound repository: the default organization's lessons and preferences.
		const outside = binding.contextSource === "default";
		// Decision capture adds a read only while this chat has a question on file.
		const capture =
			binding.decisionCapture === true &&
			Boolean(session) &&
			peek(questionPath(captureStatePath(env, session!))) !== undefined;
		const { command, source, login, principal, probe } =
			await resolvePromptCredentials(deps, binding, outside, now, trace);
		// Only the session that registered them; titles stay local.
		const delegations = session
			? readDelegations(env, session)
					.filter((d) => d.workspace === binding.workspace)
					.slice(0, DELEGATION_LIMIT)
			: [];
		const lessons: LessonsQuery = {
			harness,
			repo: repoSlug(binding.origin),
			topics: [],
			catalog: true,
		};
		// The lesson catalog is shared for CACHE_TTLS_MS.lessons, so feedback from another harness arrives within it.
		const nextWorkKey = `${principal}|${binding.mcpUrl}|${binding.projectId}|${harness}|${session ?? ""}|${binding.workItemId ?? ""}`;
		const cached = {
			nextWork: readCache(env, "next-work", nextWorkKey, now),
		};
		if (!outside && session && !cached.nextWork?.fresh)
			binding.nextWork = {
				projectId: binding.projectId,
				harness,
				selected: binding.workItemId,
			};
		// Reading this chat's existing rows does not opt the organization into recording.
		const ledger = Boolean(session) && source === "stored-login";
		if (ledger)
			binding.ledger = {
				session,
				harness,
				projectId: binding.projectId,
				repository: outside
					? null
					: repositoryName(binding.origin, binding.root).slice(0, 200),
			};
		const liveSources = [
			binding.contextOutputId ? "shared" : undefined,
			binding.preferencesOutputId ? "preferences" : undefined,
			binding.workItemId ? "work" : undefined,
			delegations.length ? "delegations" : undefined,
			ledger ? "requests" : undefined,
		].filter((name): name is string => name !== undefined);
		const gateway = async (): Promise<JsonObject> => {
			if (!liveSources.length) return {};
			try {
				return await trace(
					"gateway",
					read(
						[
							...command,
							"code",
							gatewayCode(
								{ ...binding, nextWork: undefined },
								undefined,
								delegations.map((d) => d.id),
								ledger,
							),
						],
						GATEWAY_MS,
					),
				);
			} catch {
				// Keep independent live sources available when a gateway read fails.
				return Object.fromEntries(
					liveSources.map((name) => [
						name,
						name === "delegations" ? [] : { unavailable: true },
					]),
				);
			}
		};
		const priorities = async (): Promise<JsonObject | undefined> => {
			if (cached.nextWork?.fresh) return cached.nextWork.value;
			if (!binding.nextWork) return undefined;
			try {
				const result = await trace(
					"priorities",
					read(
						[...command, "code", gatewayCode({ nextWork: binding.nextWork })],
						GATEWAY_MS,
					),
				);
				return result.nextWork;
			} catch {
				return undefined;
			}
		};
		const cooldown = fileGatewayCooldown(
			env.TEDIX_CONFIG_DIR ? { configDir: env.TEDIX_CONFIG_DIR } : undefined,
		);
		const gatewayUrl = String(binding.mcpUrl);
		// Every local session on this repository, harness and login shares one
		// catalog copy for a short window instead of reading it each turn.
		const catalog = async (): Promise<JsonObject> => {
			let empty = false;
			try {
				return await readRecallCache(
					env,
					JSON.stringify([principal, binding.mcpUrl, command, lessons]),
					async () => {
						const result = await trace(
							"lesson-catalog",
							read([...command, "code", gatewayCode({}, lessons)], 9000),
						);
						if (isObject(result.lessons)) return result.lessons;
						empty = true;
						throw new Error("No lesson catalog");
					},
					() => now,
					{
						kind: "lessons",
						cacheOnly: cooldown.read(gatewayUrl) > now.getTime(),
					},
				);
			} catch {
				return empty
					? { unavailable: true }
					: { unavailable: true, readFailed: true };
			}
		};
		// Slow documents or request history must not suppress lessons or priorities.
		const [, captured, data, nextWork, lessonCatalog] = await Promise.all([
			probe(),
			capture && source === "stored-login" && typeof login === "string" && login
				? trace(
						"answers",
						captureContext(
							deps,
							{ ...binding, command, user: login },
							session!,
						),
					)
				: Promise.resolve([] as string[]),
			gateway(),
			priorities(),
			catalog(),
		]);
		data.lessons = lessonCatalog;
		if (nextWork) data.nextWork = nextWork;
		if (cached.nextWork?.fresh) data.nextWork = cached.nextWork.value;
		else if (isObject(data.nextWork) && Array.isArray(data.nextWork.data))
			writeCache(env, "next-work", nextWorkKey, data.nextWork, now);
		if (
			isObject(data.lessons) &&
			data.lessons.unavailable === true &&
			data.lessons.readFailed !== true
		) {
			await new Promise((resolve) => setTimeout(resolve, 150));
			try {
				const retry = await trace(
					"lessons-retry",
					read([...command, "code", gatewayCode({}, lessons)], 3000),
				);
				if (isObject(retry.lessons)) data.lessons = retry.lessons;
			} catch {
				/* Keep the original unavailable result; never attempt a third read. */
			}
		}
		const scope = contextHash([
			principal,
			binding.mcpUrl,
			binding.preferencesWorkspaceId,
			binding.preferencesOutputId,
			binding.credentialOrganizationId,
		]);
		const previous = session ? readDelivery(env, session, scope) : {};
		let selection: LessonSelection | undefined;
		if (isObject(data.lessons) && Array.isArray(data.lessons.lessons)) {
			selection = await selectPromptLessons(
				data.lessons.lessons as AgentSessionLesson[],
				{
					prompt: typeof event.prompt === "string" ? event.prompt : undefined,
					workTitle: data.work?.item?.title,
					sessionId: session,
					shownIds: session ? readShownLessons(env, session) : [],
					budgetBytes: LESSON_BYTES,
				},
			);
			if (session) claimLessons(env, session, selection.carriedLessonIds);
			data.lessons = {
				...data.lessons,
				lessons: selection.lessons,
				truncated:
					data.lessons.truncated === true ||
					selection.selectedLessonIds.length < data.lessons.lessons.length,
				holdout: selection.holdout,
			};
		}
		if (selection?.selectedLessonIds.length) {
			const validationStartedAt = Date.now();
			const validationMs = Math.min(
				9000,
				14_000 - (validationStartedAt - startedAt),
			);
			if (
				validationMs < 500 ||
				cooldown.read(gatewayUrl) > validationStartedAt
			) {
				data.lessons = { unavailable: true };
			} else {
				try {
					const validated = await trace(
						"lessons-validate",
						read(
							[
								...command,
								"code",
								gatewayCode(
									{},
									{
										...lessons,
										catalog: true,
										selectedLessonIds: selection.selectedLessonIds,
									},
								),
							],
							validationMs,
						),
					);
					if (
						!isObject(validated.lessons) ||
						validated.lessons.unavailable === true
					)
						throw new Error("lesson validation unavailable");
					const approved = new Map(
						(validated.lessons.lessons ?? []).map((l: AgentSessionLesson) => [
							l.id,
							l,
						]),
					);
					data.lessons = {
						...data.lessons,
						holdout: selection.holdout,
						lessons: selection.lessons.flatMap((l) =>
							approved.has(l.id) ? [approved.get(l.id)] : [],
						),
					};
				} catch {
					data.lessons = { unavailable: true };
				}
			}
		}
		const hashes = deliveryHashes(data);
		const unchanged: ContextDelivery = {};
		for (const name of ["preferences", "staleRequests"] as const)
			if (hashes[name] && hashes[name] === previous[name])
				unchanged[name] = hashes[name];
		// A claimed OS answer is delivered even when the shared context fails.
		let context: string;
		const delivered: DeliveredSources = {};
		try {
			context = render(
				binding,
				data,
				now,
				// The claimed OS answer follows the context and must fit too.
				budget -
					captured.reduce(
						(size, line) => size + Buffer.byteLength(line, "utf8") + 1,
						0,
					),
				delegations,
				unchanged,
				delivered,
			);
			if (session) forgetDelegations(env, session, settledDelegationIds(data));
		} catch {
			context = UNAVAILABLE;
		}

		const message = [context, ...captured].filter(Boolean).join("\n");
		if (message) {
			send(message);
			if (
				session &&
				context !== UNAVAILABLE &&
				!boundedContext(message, budget).includes(TRUNCATION_NOTE)
			) {
				const receipt = { ...previous };
				for (const name of ["preferences", "staleRequests"] as const)
					if (delivered[name] && hashes[name]) receipt[name] = hashes[name];
				if (delivered.lessons && selection)
					claimLessons(env, session, selection.selectedLessonIds);
				writeDelivery(env, session, scope, receipt);
				if (
					(delivered.lessons || selection?.holdout) &&
					selection?.selectedLessonIds.length
				) {
					try {
						deps.deferRead?.(
							[...command, "code"],
							gatewayCode(
								{},
								{
									...lessons,
									catalog: false,
									sessionId: session,
									selectedLessonIds: selection.selectedLessonIds,
								},
							),
						);
					} catch {
						// Measurement cannot invalidate context already emitted to the host.
					}
				}
			}
		}
	} catch {
		send(UNAVAILABLE);
	}
}
