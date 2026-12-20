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
