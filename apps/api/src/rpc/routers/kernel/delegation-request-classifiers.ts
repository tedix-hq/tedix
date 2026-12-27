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
const ACTION_BOUNDARY =
	/[;,\n]|[.!?](?=\s|$)|\s+&&\s+|\s+(?:and|then|but|und)\s+/i;
const REQUEST_PREFIX =
	/^\s*(?:[-*]\s+)?(?:(?:please|then|also|next|bitte)\s+)*(?:(?:can|could|would|will) you\s+)?(?:please\s+)?`?/i;
const CODING_ACTION =
	/^(?:fix|refactor|implement|patch|commit|rebase|behebe)\b/i;
const PUSH_COMMAND = /^(?:(?:run|execute)\s+`?)?(?:git|bun\s+run)\s+push\b/i;
const PUBLICATION_ACTION =
	/^(?:push|pushe|ship|commit|publish|merge|land|get)\b/i;
const GIT_DESTINATION =
	/\b(?:to|into|onto|on|auf|nach)\s+(?:the\s+)?`?(?:(?:origin\/)?main|origin|refs\/heads\/[^\s`]+|(?:remote\s+)?branch)\b/i;
const PUSH_EXISTING_CODE =
	/^push\s+(?:(?:the|these|those|this|your|my|a)\s+)?(?:fix|changes?|commits?|branch|patch)\b/i;
const PUSH_AFTER_CODING = /^push(?:\s+(?:it|when|after)\b.*)?$/i;

/** Free-text ingress and older orders have no declared Git push capability. */
export function requestsRepositoryPush(content: string): boolean {
	const actions = delegationRequestContent(content)
		.split(ACTION_BOUNDARY)
		.map((clause) => clause.replace(REQUEST_PREFIX, "").trim());
	const codingRequest = actions.some((action) => CODING_ACTION.test(action));

	return actions.some(
		(action) =>
			(PUSH_COMMAND.test(action) && !/\s(?:--dry-run|-n)\b/.test(action)) ||
			(PUBLICATION_ACTION.test(action) && GIT_DESTINATION.test(action)) ||
			(codingRequest &&
				(PUSH_EXISTING_CODE.test(action) || PUSH_AFTER_CODING.test(action))),
	);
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
