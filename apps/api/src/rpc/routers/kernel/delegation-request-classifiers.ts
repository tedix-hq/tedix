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
const PUBLISH_CHANGE =
	/\b(?:git\s+push|bun\s+run\s+push|(?:and|then)\s+push|push\s+(?:it|(?:(?:the|your|this)\s+)?(?:fix|changes?|commits?|branch|patch)|(?:directly\s+)?to)|(?:land|merge|publish)\s+(?:it|this|the\s+(?:fix|changes?|commits?|branch|code|patch)|(?:to|into|on)\s+(?:main|origin\/main)))\b/i;
const NO_PUBLISH =
	/\b(?:do not|don't|don’t|never|without|no|must not|should not)\s+(?:\w+\s+){0,2}(?:push|publish|merge|land)\b[^.!?;\n]*?(?=,|\bbut\b|[.!?;\n]|$)/gi;

export const CLOUD_PUSH_REFUSAL =
	"The cloud computer cannot push to tedix-hq/tedix because publishing requires a verified runner with an active Work Attempt. Hand the coding Work Item to a Mac runner using `tedix -w connect work handoff <work-item-id> --host codex --launch`.";

/** This repository's pre-push check requires a runner with a live Work Attempt. */
export function cloudPushRefusal(
	content: string | undefined,
	repositoryUrl?: string | null,
): string | undefined {
	if (!content) return;
	const request = delegationRequestContent(content);
	if (
		!TEDIX_SOURCE_REPOSITORY.test(repositoryUrl ?? "") &&
		!TEDIX_SOURCE_REPOSITORY.test(request)
	)
		return;
	const requestedActions = request.replace(NO_PUBLISH, (clause) =>
		/\b(?:until|unless|before)\b/i.test(clause) ? clause : " ",
	);
	if (!PUBLISH_CHANGE.test(requestedActions)) return;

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
