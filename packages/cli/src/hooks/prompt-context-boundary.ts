import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { readCache, writeCache } from "./context-cache";
import {
	type HookDeps,
	type JsonObject,
	type hookTrace,
	insideRoot,
	isObject,
	readOrganizationContext,
	PROFILE,
	UUID,
} from "./hook-io";

export const LESSON_BYTES = 2800;
/** Open delegations named per turn; settled ones drop off the local list. */
export const DELEGATION_LIMIT = 8;
/** Live organization probe; a fresh cached id replaces it. */
const PROBE_MS = 6000;

export interface LessonsQuery {
	harness: string;
	repo?: string;
	topics: string[];
	catalog?: boolean;
	selectedLessonIds?: string[];
	sessionId?: string;
}

const TARGET_KEYS = [
	"osWorkspaceId",
	"contextOutputId",
	"workItemId",
	"preferencesWorkspaceId",
	"preferencesOutputId",
] as const;
const REPO = /^[a-z0-9.-]+(?:\/[a-z0-9._-]+)+$/;
const TOPIC_STOP = new Set([
	"codex",
	"claude",
	"agent",
	"main",
	"work",
	"worktree",
	"feat",
	"fix",
	"chore",
	"the",
	"and",
]);

/** Git origin → `host/owner/repo`, without credentials, or undefined. */
export function repoSlug(origin: unknown): string | undefined {
	if (typeof origin !== "string" || origin.length > 500) return undefined;
	let value = origin.trim();
	const scp = /^[^@/:]+@([^:/]+):(.+)$/.exec(value);
	if (scp) value = `${scp[1]}/${scp[2]}`;
	else {
		try {
			const url = new URL(value);
			value = `${url.hostname}${url.pathname}`;
		} catch {
			return undefined;
		}
	}
	const slug = value
		.toLowerCase()
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
	return REPO.test(slug) ? slug : undefined;
}

/** Task hints from the branch name only (never prompt text). */
export function branchTopics(branch: unknown): string[] {
	if (typeof branch !== "string") return [];
	return [
		...new Set(
			branch
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.filter(
					(word) =>
						word.length >= 3 &&
						word.length <= 30 &&
						!TOPIC_STOP.has(word) &&
						!/^[0-9a-f]{6,}$/.test(word) &&
						!/^[0-9]+$/.test(word),
				),
		),
	].slice(0, 8);
}

/** One boundary-only read of a selected Work Item and its existing purpose path. */
export function workBoundaryCode(workItemId: string): string {
	if (!UUID.test(workItemId)) throw new Error("invalid Work Item id");
	return `async () => await home.read_work_boundary(${codeModeLiteral({ workItemId, _fields: ["item", "project", "objective"] })})`;
}

/** A single focus line for task and purpose changes. */
export function workBoundaryLine(data: JsonObject, now: Date): string {
	const item = data.item;
	if (
		!isObject(item) ||
		!UUID.test(String(item.id ?? "")) ||
		!UUID.test(String(item.organizationId ?? "")) ||
		typeof item.title !== "string"
	)
		throw new Error("unexpected Work boundary item");
	const project = data.project;
	if (isObject(project) && project.unavailable !== true) {
		if (
			project.id !== item.projectId ||
			project.organizationId !== item.organizationId
		)
			throw new Error("Work boundary project mismatch");
	}
	const objectiveId =
		typeof item.objectiveId === "string"
			? item.objectiveId
			: isObject(project) && project.unavailable !== true
				? project.objectiveId
				: undefined;
	const objective = data.objective;
	const work = JSON.stringify(focusText(item.title, 160));
	if (
		(isObject(project) && project.unavailable === true && !item.objectiveId) ||
		(isObject(objective) && objective.unavailable === true)
	)
		return `Focus: Work ${work} -> objective unavailable; verify its current purpose path before deciding whether to continue or park it.`;
	if (!objectiveId || !isObject(objective) || objective.status !== "active")
		return `Focus: Work ${work} has no path to an active objective. If it is still worth doing, park it with a next step + review date; otherwise stop.`;
	if (
		objective.id !== objectiveId ||
		objective.organizationId !== item.organizationId ||
		typeof objective.title !== "string"
	)
		throw new Error("Work boundary objective mismatch");
	const success = focusText(
		objective.successCriteria ??
			item.acceptanceContract?.doneLooksLike ??
			"not set",
		300,
	);
	const target = String(
		item.deadline ??
			item.dueDate ??
			(isObject(project) && project.unavailable !== true
				? project.targetDate
				: "") ??
			"",
	);
	return `Focus: Work ${work} -> objective ${JSON.stringify(focusText(objective.title, 160))} -> success ${JSON.stringify(success)} -> ${daysLeft(target, now)}.`;
}

function focusText(value: unknown, limit: number): string {
	const text = String(value).replace(/\s+/g, " ").trim();
	if (text.length <= limit) return text;
	const prefix = text.slice(0, limit - 1);
	const end = prefix.lastIndexOf(" ");
	return `${end < 0 ? "" : prefix.slice(0, end)}…`;
}

function daysLeft(target: string, now: Date): string {
	const parsed = Date.parse(target);
	if (!target || !Number.isFinite(parsed)) return "days left not set";
	const date = new Date(parsed);
	const targetDay = Date.UTC(
		date.getUTCFullYear(),
		date.getUTCMonth(),
		date.getUTCDate(),
	);
	const today = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate(),
	);
	const days = Math.round((targetDay - today) / 86_400_000);
	return days >= 0
		? `${days} day${days === 1 ? "" : "s"} left (target ${target.slice(0, 10)})`
		: `${-days} day${days === -1 ? "" : "s"} overdue (target ${target.slice(0, 10)})`;
}

/**
 * Only validated local identifiers enter the source. Incoming user text never does.
 * Each source is read on its own: a forbidden or missing document comes back as
 * `{unavailable: true}` (no error text) so the readable ones still reach the session.
 */
export function gatewayCode(
	binding: JsonObject,
	lessons?: LessonsQuery,
	delegationIds: readonly string[] = [],
	requests = false,
): string {
	const target: JsonObject = Object.fromEntries(
		TARGET_KEYS.map((key) => [key, binding[key] ?? null]),
	);
	if (
		requests &&
		isObject(binding.ledger) &&
		UUID.test(String(binding.ledger.session))
	)
		target.requests = binding.ledger;
	const ids = delegationIds
		.filter((id) => UUID.test(id))
		.slice(0, DELEGATION_LIMIT);
	if (ids.length) target.delegations = ids;
	if (lessons)
		target.lessons = {
			harness: lessons.harness,
			...(lessons.catalog ? { catalog: true } : {}),
			...(lessons.selectedLessonIds
				? { selectedLessonIds: lessons.selectedLessonIds }
				: {}),
			...(lessons.repo ? { repo: lessons.repo } : {}),
			...(lessons.topics.length ? { topics: lessons.topics } : {}),
			budgetBytes: LESSON_BYTES,
			...(lessons.sessionId && UUID.test(lessons.sessionId)
				? { sessionId: lessons.sessionId }
				: {}),
		};
	if (
		isObject(binding.nextWork) &&
		UUID.test(String(binding.nextWork.projectId)) &&
		["codex", "claude-code", "devin"].includes(binding.nextWork.harness)
	)
		target.nextWork = binding.nextWork;
	return `async () => await home.read_turn_context(${codeModeLiteral(target)})`;
}

export async function resolvePromptCredentials(
	deps: HookDeps,
	binding: JsonObject,
	outside: boolean,
	now: Date,
	trace: ReturnType<typeof hookTrace>,
) {
	const { env, read } = deps;
	if (
		!PROFILE.test(String(binding.workspace ?? "")) ||
		// Outside a repository a project is optional (capture only).
		((!outside || binding.projectId !== undefined) &&
			!UUID.test(String(binding.projectId ?? "")))
	)
		throw new Error("invalid profile or project");
	if (env.TEDIX_WORKSPACE && env.TEDIX_WORKSPACE !== binding.workspace)
		throw new Error("explicit profile conflicts with binding");
	// The resolver verifies Git origin/profile/branch. Check current directory containment too.
	if (outside) {
		// Only the organization-wide preferences document applies outside a repository.
		for (const key of TARGET_KEYS)
			if (!key.startsWith("preferences")) delete binding[key];
		delete binding.origin;
		delete binding.branch;
	} else if (!insideRoot(binding.root, deps.cwd))
		throw new Error("wrong checkout");
	for (const key of TARGET_KEYS)
		if (
			binding[key] !== undefined &&
			binding[key] !== null &&
			!UUID.test(String(binding[key]))
		)
			throw new Error("invalid identifier");
	if (Boolean(binding.osWorkspaceId) !== Boolean(binding.contextOutputId))
		throw new Error("incomplete output selection");
	if (
		Boolean(binding.preferencesWorkspaceId) !==
		Boolean(binding.preferencesOutputId)
	)
		throw new Error("incomplete preference selection");
	const command = ["-w", binding.workspace];
	const auth = await trace(
		"auth",
		read([...command, "auth", "status", "--json"], 3000),
	);
	const source = String(auth.wouldUse ?? "");
	if (
		auth.workspace !== binding.workspace ||
		auth.mcpUrl !== binding.mcpUrl ||
		(!binding.organization && auth.storedLogin?.org !== binding.org)
	)
		throw new Error("credential organization or gateway mismatch");
	const login = auth.storedLogin?.loginId;
	// Cache keys: profile, organization and signed-in user, plus what each read selects.
	const principal = [
		binding.workspace,
		binding.org,
		typeof login === "string" ? login : source,
	].join("|");
	/** Resolves the credential's live organization id, or throws. */
	let probe: () => Promise<void> = async () => {};
	if (binding.organization) {
		const selected = auth.storedLogin?.accessToken?.selectedOrganizations ?? [];
		if (
			source !== "stored-login" ||
			binding.organization !== binding.org ||
			!Array.isArray(selected) ||
			(!selected.includes(binding.organization) && !binding.scopeRoutingHint)
		)
			throw new Error("organization no longer selected");
		command.push("--organization", binding.organization);
		const key = `${principal}|${binding.mcpUrl}`;
		const known = readCache(env, "organization", key, now);
		if (
			!binding.scopeRoutingHint &&
			known?.fresh &&
			UUID.test(String(known.value.organizationId ?? ""))
		)
			binding.credentialOrganizationId = known.value.organizationId;
		else
			probe = async () => {
				const runtime = await trace(
					"organization",
					readOrganizationContext(read, command, PROBE_MS),
				);
				binding.credentialOrganizationId = runtime.organizationId;
				writeCache(
					env,
					"organization",
					key,
					{ organizationId: runtime.organizationId },
					now,
				);
			};
	}
	if (source.startsWith("external-agent:")) {
		const external = isObject(auth.externalAgent) ? auth.externalAgent : {};
		if (
			!external.configured ||
			external.mcpUrl !== binding.mcpUrl ||
			!UUID.test(String(external.organizationId ?? ""))
		)
			throw new Error("unverified external credential");
		binding.credentialOrganizationId = external.organizationId;
	} else if (source !== "stored-login") {
		throw new Error("explicit credential cannot be correlated safely");
	}
	return { command, source, login, principal, probe };
}
