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
	/^\s*(?:[-*]\s+)?(?:(?:please|then|now|also|next|bitte|make sure to)\s+)*(?:(?:can|could|would|will) you\s+)?(?:please\s+)?`?/i;
const NON_ACTION =
	/^(?:do not|don['’]t|never|without|avoid|skip|explain|describe|what|why|how|whether)\b/i;
const CODING_ACTION =
	/^(?:fix|refactor|implement|patch|commit|rebase|behebe)\b|^(?:add|update|change|edit|make)\b.*\b(?:tests?|readme|code|files?|changes?|label)\b/i;
const PUSH_COMMAND =
	/^(?:(?:run|execute)\s+`?)?(?:git|bun\s+run)\s+push\b(?!\s+(?:is|does|means|would|should|can|will)\b)/i;
const CODE_OBJECT = String.raw`(?:(?:the|these|those|this|your|my|a)\s+)?(?:fix|changes?|commits?|branch|patch|pull request)`;
const CODE_OR_PRONOUN = `(?:${CODE_OBJECT}|it|this|them)`;
const GIT_DESTINATION =
	/(?:upstream|(?:to|into|onto|on|auf|nach)\s+(?:the\s+)?`?(?:(?:origin\/)?main|origin(?:\s+main)?|refs\/heads\/[^\s`]+|(?:remote\s+)?branch))/
		.source;
const ACTION_END = String.raw`(?:\s+(?:when|after|once|if)\b.*)?$`;
const PUSH_ACTION = new RegExp(
	String.raw`^(?:push|pushe)(?:\s+${CODE_OR_PRONOUN})?(?:\s+${GIT_DESTINATION})?${ACTION_END}`,
	"i",
);
const PUBLISH_TO_GIT = new RegExp(
	String.raw`^(?:(?:ship|commit|publish|merge|land)(?:\s+${CODE_OR_PRONOUN})?|get\s+${CODE_OR_PRONOUN})\s+${GIT_DESTINATION}${ACTION_END}`,
	"i",
);
const PUBLISH_OBJECT = new RegExp(
	String.raw`^(?:publish|merge|land)\s+${CODE_OBJECT}${ACTION_END}`,
	"i",
);
const PUBLISH_PRONOUN = new RegExp(
	String.raw`^(?:publish|merge|land)\s+(?:it|this|them)${ACTION_END}`,
	"i",
);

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
			if (NON_ACTION.test(action)) {
				previousAction = action;
				break;
			}
			if (
				(PUSH_COMMAND.test(action) && !/\s(?:--dry-run|-n)\b/.test(action)) ||
				PUSH_ACTION.test(action) ||
				PUBLISH_TO_GIT.test(action) ||
				PUBLISH_OBJECT.test(action) ||
				(PUBLISH_PRONOUN.test(action) &&
					(!previousAction || CODING_ACTION.test(previousAction)))
			)
				return true;
			previousAction = action;
		}
	}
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
