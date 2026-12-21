/**
 * Routers that authorize per principal class inside handler bodies rather than
 * with middleware. Every entry must actually branch on `context.authType` AND
 * consult `context.apiKey?.scopes` — the lint verifies this and rejects stale
 * entries, so adding a file here cannot quietly hide a real gap.
 */
export const HAND_ROLLED_AUTHZ: Record<string, string> = {
	"external-agent-identity.ts":
		"External-agent identity reads, knowledge lifecycle, and verification fixtures use governance or verified agent session checks.",
	"external-agent-session-auth.ts":
		"Workload exchange verifies the bound identity and scope ceiling. Session resolution and attribution require the trusted gateway binding.",
	"external-agent-mcp-credentials.ts":
		"MCP credential revocation requires the matching gateway-verified session and client.",
	"mcp-credential-issue.ts":
		"MCP credential issuance binds the authenticated principal and limits grants to the target Descope resource's approved scopes.",
	"external-agent-principals.ts":
		"External-agent principal mutations use shared governance checks or verified owner/admin membership; M2M enrollment is bounded by the resource's approved scopes.",
	"external-agent-reputation.ts":
		"Reputation procedures use shared governance checks and bind submitted reviews to the signed-in user, certification service, or credential-bound external-agent session.",
	"owner-host-sessions.ts":
		"Opening and resolving owner-host sessions requires an authenticated human and verified membership; session teardown requires the matching verified gateway session or governance authority.",
	"images-backfill.ts":
		"Legacy image backfill requires platform:admin for both user permissions and machine scopes.",
	"images-delete.ts":
		"Image deletion requires the permission or scope for the target entity type and verifies target ownership before deleting.",
	"images-upload.ts":
		"Image uploads require the permission or scope for the target entity type and verify target ownership before issuing or storing an upload.",
	"work-items/coordination-git.ts":
		"Board coordination and Git settlement use authOs from work-authorization: external agents, tedis and operators get different verbs, and the claim CAS is enforced in the write predicate.",
	"work-items/creation-reads.ts":
		"Work source writes use authOs from work-authorization and scope source ownership to the calling organization.",
	"work-items/work-graph-reads.ts":
		"Work graph procedures use authOs from work-authorization; applying repairs additionally checks the Work write scope and the actor.",
	"work-items/work-item-create.ts":
		"Work creation uses authOs from work-authorization and checks principal-specific creation policy in the handler.",
	"work-items/work-item-get.ts":
		"Work detail reads use authOs from work-authorization and check access to the requested Work Item.",
	"work-items/lifecycle-marketing.ts":
		"Board lifecycle and marketing writes use authOs from work-authorization, plus operation-specific CMO and evidence gates in handler bodies.",
};

type InlineHandler = {
	name: string;
	chain: string;
	lineOffset: number;
};

/**
 * Extract procedures declared directly inside `os.router({ ... })` objects.
 * The top-level block parser otherwise sees only the router builder and misses
 * each nested `.handler(...)` chain — which previously hid real single-plane
 * procedures in MCP health/eval and runtime routers.
 */
export function collectInlineHandlers(rhs: string): InlineHandler[] {
	const lines = rhs.split("\n");
	const handlers: InlineHandler[] = [];
	for (let handlerLine = 0; handlerLine < lines.length; handlerLine++) {
		if (!lines[handlerLine]?.includes(".handler(")) continue;
		for (
			let propertyLine = handlerLine;
			propertyLine >= Math.max(0, handlerLine - 12);
			propertyLine--
		) {
			const property = lines[propertyLine]?.match(/^\s*(\w+)\s*:\s*(.*)$/);
			if (!property) continue;
			const expression = [
				property[2],
				...lines.slice(propertyLine + 1, handlerLine + 1),
			].join("\n");
			const handlerAt = expression.indexOf(".handler(");
			if (handlerAt < 0) continue;
			const chain = expression.slice(0, handlerAt).trim();
			if (!/^\w+(?:\.\w+)+/.test(chain)) continue;
			handlers.push({
				name: property[1]!,
				chain,
				lineOffset: propertyLine,
			});
			break;
		}
	}
	return handlers;
}

const WITH_PERMISSION_RE = /withPermission\(/;
const DIRECT_SCOPE_RE = /createScopeMiddleware\(|withAuthorization\(/;
const EXACT_API_KEY_SCOPE_RE = /withExactApiKeyScope\(/;
const HAND_ROLLED_AUTHZ_MARKER_RE = /HAND_ROLLED_AUTHZ:\s*[^\n]{12,}/;
const HANDLER_OWNED_USER_AUTHZ_SHAPE_RE =
	/withAuthorization\(\s*\{\s*handlerOwnedUserAuthorization:/;
const HANDLER_OWNED_USER_AUTHZ_RATIONALE_RE =
	/withAuthorization\(\s*\{\s*handlerOwnedUserAuthorization:\s*"[^"\n]{12,}"\s*,?\s*\}/;

export function collectScopeOnlyAuthzNames(
	source: string,
): ReadonlySet<string> {
	return new Set(
		[...source.matchAll(/(\w+):\s*withAuthorization\(\s*null\b/g)].map(
			(match) => match[1]!,
		),
	);
}

function authzReferences(chain: string): string[] {
	return [...chain.matchAll(/AUTHZ\.(\w+)/g)].map((match) => match[1]!);
}

export function hasRbacGuard(
	chain: string,
	scopeOnlyAuthzNames: ReadonlySet<string>,
): boolean {
	if (EXACT_API_KEY_SCOPE_RE.test(chain)) return true;
	if (WITH_PERMISSION_RE.test(chain)) return true;
	if (authzReferences(chain).some((name) => !scopeOnlyAuthzNames.has(name))) {
		return true;
	}
	if (HANDLER_OWNED_USER_AUTHZ_SHAPE_RE.test(chain)) return false;
	return [...chain.matchAll(/withAuthorization\(\s*([^,\s)]+)/g)].some(
		(match) => match[1] !== "null",
	);
}

export function hasScopeGuard(chain: string): boolean {
	return (
		DIRECT_SCOPE_RE.test(chain) ||
		EXACT_API_KEY_SCOPE_RE.test(chain) ||
		authzReferences(chain).length > 0
	);
}

export function hasInlineHandRolledRbac(
	chain: string,
	scopeOnlyAuthzNames: ReadonlySet<string>,
): boolean {
	if (HANDLER_OWNED_USER_AUTHZ_RATIONALE_RE.test(chain)) return true;
	const usesScopeOnlyAuthz = authzReferences(chain).some((name) =>
		scopeOnlyAuthzNames.has(name),
	);
	return (
		(/withAuthorization\(\s*null\b/.test(chain) || usesScopeOnlyAuthz) &&
		HAND_ROLLED_AUTHZ_MARKER_RE.test(chain)
	);
}
