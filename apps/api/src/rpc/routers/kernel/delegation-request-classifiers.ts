import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

/** CLI repository metadata supplies context, never additional requested access. */
export function delegationRequestContent(content: string): string {
	return content.split(/\n\nLocal terminal context:\n- cwd: /, 1)[0] ?? content;
}

const OWN_MACHINE =
	/\b(?:my|our)\s+(?:own\s+)?(?:mac(?:book)?(?:\s+(?:pro|air|mini|studio))?|imac|laptop|computer|machine|desktop|pc)\b/i;

/**
 * "On my Mac" names a computer the organization connected to Tedix, which the
 * delegated tedi reaches with its machine command tools, not a cloud computer.
 */
export function isOwnMachineRequest(content: string): boolean {
	return OWN_MACHINE.test(delegationRequestContent(content));
}

const TEDIX_SOURCE_REPOSITORY =
	/\btedix-hq\/tedix(?:\.git)?(?![\w-]|\.[\w.-])/i;
const REQUEST_BOUNDARY = /[;\n]|[.!?](?=\s|$)|\s+&&\s+|,?\s+(?:then|but)\s+/i;
const ACTION_BOUNDARY = /,|\s+(?:and|or|und)\s+/i;
const REQUEST_PREFIX =
	/^\s*(?:[-*]\s+)?(?:(?:can|could|would|will) you\s+)?(?:(?:please|then|now|also|next|finally|bitte|make sure to)\s+)*`?/i;
const NON_ACTION =
	/^(?:do not|don['’]t|must not|should not|no|never|without|avoid|skip|explain|describe|define|what|why|how|whether)\b/i;
const PUSH_COMMAND =
	/^(?:(?:run|execute)\s+`?)?(?:git|bun\s+run)\s+push\b(?!\s+(?:is|does|means|would|should|can|will)\b)/i;
const PUBLICATION_ACTION =
	/^(push|pushe|publish|merge|land|ship|commit|get)\b/i;
const CONDITION = /(?:^|\s+)(?:when|after|once|if)\b.*$/i;
const DESTINATION =
	/(?:^|\s+)(?:(?:\w+ly)\s+)?(?:to|into|onto|on|in|auf|nach)\s+/i;
const GIT_DESTINATION =
	/^(?:the\s+)?`?(?:main|master|trunk|origin|upstream|head|github|gitlab|bitbucket|(?:remote\s+)?repo(?:sitory)?|(?:[\w./-]+\s+)?branch|[\w.-]+\/[\w./-]+)\b|^https?:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\//i;
const CODE_OBJECT =
	/^(?:fix|changes?|commits?|branch(?:es)?|patch|pull request|pr|code|head|tags?)\b/i;
const PRONOUN = /^(?:it|them)\b|^(?:this|that)(?:\s+\w+ly)?$/i;
const NON_CODE_ARTIFACT =
	/\b(?:release notes?|reports?|documents?|notion|posts?|articles?|drafts?|spreadsheets?|slides?|newsletters?|push notifications?|phone|push to talk)\b/i;

/** Free-text ingress and older orders have no declared Git push capability. */
export function requestsRepositoryPush(content: string): boolean {
	let previousAction: string | undefined;
	for (const request of delegationRequestContent(content).split(
		REQUEST_BOUNDARY,
	)) {
		for (const clause of request.split(ACTION_BOUNDARY)) {
			const action = clause
				.replace(REQUEST_PREFIX, "")
				.trim()
				.replace(/`$/, "");
			if (!action) continue;
			// A conjunction can join verbs within an explanation or prohibition.
			if (NON_ACTION.test(action)) break;
			if (isPublicationAction(action, previousAction)) return true;
			previousAction = action;
		}
	}
	return false;
}

function isPublicationAction(action: string, previousAction?: string): boolean {
	if (PUSH_COMMAND.test(action)) return !/\s(?:--dry-run|-n)\b/.test(action);
	const verb = action.match(PUBLICATION_ACTION)?.[0].toLowerCase();
	if (!verb) return false;
	const argument = action.slice(verb.length).trim().replace(CONDITION, "");
	const destination = DESTINATION.exec(argument);
	const target = destination
		? argument.slice(destination.index + destination[0].length)
		: "";
	if (/\blocal(?:ly)?\b/i.test(target) || /\blocal(?:ly)?$/i.test(argument))
		return false;
	const gitDestination =
		GIT_DESTINATION.test(target) || /\bupstream$/i.test(argument);
	const object = argument
		.slice(0, destination?.index ?? argument.length)
		.trim()
		.replace(/(?:^|\s+)(?:up|upstream)$/i, "")
		.replace(
			/^(?:all(?: of)?\s+)?(?:(?:the|these|those|this|that|your|my|our|a)\s+)?`?/i,
			"",
		)
		.replace(/`$/, "");

	// Match the object by its head. Qualifiers such as "for the login bug"
	// and destinations such as "to GitHub" do not change what is published.
	const codeObject = CODE_OBJECT.test(object);
	const impliedCode =
		(!object || PRONOUN.test(object)) &&
		!NON_CODE_ARTIFACT.test(previousAction ?? "");
	if (gitDestination)
		return object ? codeObject || impliedCode : verb !== "get";
	if (NON_CODE_ARTIFACT.test(target)) return false;
	if (verb === "push" || verb === "pushe")
		return codeObject || (!target && impliedCode);
	if (verb === "publish" || verb === "merge" || verb === "land")
		return codeObject || (!target && !!object && impliedCode);
	return false;
}

export const CLOUD_PUSH_REFUSAL =
	"The cloud computer cannot push to tedix-hq/tedix because publishing requires a verified runner with an active Work Attempt. Hand the coding Work Item to a Mac runner using `tedix -w connect work handoff <work-item-id> --host codex --launch`.";

/** This repository's pre-push check requires a runner with a live Work Attempt. */
export function cloudPushRefusal(
	content: string | undefined,
	repositoryUrl?: string | null,
	requirement?: Pick<ExecutionRequirement, "requiredCapabilities">,
): string | undefined {
	const request = delegationRequestContent(content ?? "");
	if (
		!TEDIX_SOURCE_REPOSITORY.test(repositoryUrl ?? "") &&
		!TEDIX_SOURCE_REPOSITORY.test(request)
	)
		return;
	if (
		requirement?.requiredCapabilities.includes("git_push") ||
		requestsRepositoryPush(request)
	)
		return CLOUD_PUSH_REFUSAL;
}

const WORKSPACE_APP_TOOL =
	/(?:^|[._])(?:get_os_gadget_code|propose_(?:os_app_)?edit|accept_os_app_edit|(?:get|list|revise)_os_gadgets?|list_os_app_revisions|preview_os_app_draft)$/;

/**
 * A Tedix workspace app (gadget) keeps its client.js/server.js in Tedix app
 * revisions, so changing one is an app edit through the app tools, never a
 * repository checkout. A request that names the repository or codebase
 * stays repository work.
 */
export function isWorkspaceAppRequest(
	content: string,
	route: Pick<KernelRouteDecision, "plannedToolIds">,
): boolean {
	const text = delegationRequestContent(content).replace(
		/https?:\/\/\S+/gi,
		" ",
	);
	if (/\b(?:repo(?:sitory)?|codebase|source code|git)\b/i.test(text))
		return false;
	return (
		route.plannedToolIds.some((id) => WORKSPACE_APP_TOOL.test(id)) ||
		/\b(?:gadgets?|workspace apps?)\b/i.test(text)
	);
}

/**
 * Native tool ids are bare snake_case names and provider callables are
 * `namespace.tool`; a planned id of any other shape names a connected app
 * (slug, or the `mcp__<app>__<tool>` aggregate alias) rather than a tool.
 */
export function isAppLevelGrant(
	id: string,
	card: Pick<TediCapabilityCard, "apps"> | null,
): boolean {
	if (id.includes(".")) return false;
	return (
		id.startsWith("mcp__") ||
		id.includes("-") ||
		Boolean(card?.apps.includes(id))
	);
}
