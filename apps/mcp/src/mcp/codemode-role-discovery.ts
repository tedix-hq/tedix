import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	hasScope,
	PLATFORM_OPERATOR_SCOPE,
} from "@tedix/mcp-shared/auth/scopes";
import { codeModeCollisionOwners } from "./codemode-catalog-entries";
import { buildDiscoverySearch } from "./codemode-discovery-search";
import type { CodeModeExecutionRefs } from "./codemode-execution";
import {
	buildMountedCatalog,
	type CatalogMountContext,
} from "./codemode-mounted-catalog";
import { hasPlatformMcpScope } from "./handler-caller-scope";
import { NATIVE_CATALOG_REQUIRED_SCOPES } from "./native-catalog-tools";
import { PLATFORM_OPERATOR_APP_SLUG } from "./platform-operator-tools";
import type { AppTool, CallerIdentity, ServerContext } from "./server-context";
import { loadServerTools } from "./server-loaded-tools";

const QUERY = "credits";
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const STAFF_TOOLS = [
	"grant_top_up_credits",
	"set_account_credits",
	"grant_usage_reset",
] as const;
const MEMBER_CONTROL = "billing.get_my_credits";

export function roleDiscoveryProbe(
	serverCtx: ServerContext,
	tools: readonly AppTool[],
	namespaceOverrides: Record<string, string> | undefined,
	refs: CodeModeExecutionRefs,
) {
	const { app, appMetadata, appSlug, callerIdentity } = serverCtx;
	if (
		!appSlug.endsWith("-unified") ||
		!app.organizationId ||
		callerIdentity?.authType !== "external_agent" ||
		callerIdentity.organizationId !== app.organizationId ||
		!callerIdentity.externalAgentSessionId ||
		callerIdentity.allowedTools != null ||
		!NATIVE_CATALOG_REQUIRED_SCOPES.every((scope) =>
			hasScope(callerIdentity.scopes ?? [], scope),
		)
	)
		return undefined;

	const executorSessionId = callerIdentity.externalAgentSessionId;

	async function searchAs(role: "organization_member" | "platform_admin") {
		// These scopes belong to an in-memory catalog fixture. This object has no
		// server, tool handler, API client, token or person identifier.
		const scopes = ["mcp:apps.read", ...NATIVE_CATALOG_REQUIRED_SCOPES];
		if (role === "platform_admin") scopes.push(PLATFORM_OPERATOR_SCOPE);
		const caller: CallerIdentity = {
			authType: "oauth",
			organizationId: app.organizationId,
			scopes,
		};
		const context: CatalogMountContext = {
			env: serverCtx.env,
			app,
			appMetadata,
			appSlug,
			callerIdentity: caller,
			connectionAppSlug: serverCtx.connectionAppSlug,
			requestMeta: undefined,
			loadedTools: new Map(),
		};
		loadServerTools(context.loadedTools, tools, caller);
		const mounted = buildMountedCatalog(
			context,
			namespaceOverrides,
			new Set(codeModeCollisionOwners(context, namespaceOverrides).keys()),
		);
		const search = buildDiscoverySearch(
			context,
			mounted,
			Object.keys(mounted.catalog).sort(),
			{ annotateDiscovery: async (result) => result },
			refs,
		);

		let memberControlAuthorized = false;
		const found = new Map<string, { callable: string; authorized: boolean }>();
		let staffRows = 0;
		let scanned = 0;
		let total: unknown;
		for (let page = 0; page < MAX_PAGES; page++) {
			refs.signal?.throwIfAborted();
			const result = await search.execute({
				query: QUERY,
				limit: PAGE_SIZE,
				offset: scanned,
				detail: "full",
			});
			const pagination = result.meta.pagination;
			total = isRecord(pagination) ? pagination.total : undefined;
			for (const row of result.results) {
				if (!isRecord(row) || typeof row.callable !== "string") continue;
				if (row.callable === MEMBER_CONTROL && row.authorized === true)
					memberControlAuthorized = true;
				if (
					row.namespace === "platform" ||
					(Array.isArray(row.requiredScopes) &&
						row.requiredScopes.includes(PLATFORM_OPERATOR_SCOPE))
				)
					staffRows++;
				for (const name of STAFF_TOOLS) {
					if (row.callable.endsWith(`.${name}`))
						found.set(name, {
							callable: row.callable,
							authorized: row.authorized === true,
						});
				}
			}
			scanned += result.results.length;
			if (scanned === total || result.results.length === 0) break;
		}
		return {
			role,
			scopes,
			platformAdmin: hasPlatformMcpScope(caller),
			scanned,
			complete: scanned === total,
			memberControlAuthorized,
			platformNamespacePresent: Object.hasOwn(mounted.catalog, "platform"),
			staffRows,
			checks: STAFF_TOOLS.map((name) => {
				const match = found.get(name);
				return {
					name,
					present: Boolean(match),
					authorizedInProjection: match?.authorized ?? false,
					inPlatformNamespace: match?.callable === `platform.${name}`,
				};
			}),
		};
	}

	let receipt: ReturnType<typeof run> | undefined;
	async function run() {
		if (!refs.executionId || !serverCtx.codeModeCatalogComplete)
			throw new Error(
				"Role discovery verification requires a complete gateway catalog and an execution receipt",
			);
		const member = await searchAs("organization_member");
		const admin = await searchAs("platform_admin");
		const staffExpected = appSlug === PLATFORM_OPERATOR_APP_SLUG;
		const staffHidden = (result: typeof member) =>
			!result.platformNamespacePresent &&
			result.staffRows === 0 &&
			result.checks.every((check) => !check.present);
		return {
			mode: "catalog_projection",
			gateway: appSlug,
			organizationId: app.organizationId,
			executionId: refs.executionId,
			traceId: serverCtx.traceId,
			executor: "external_agent",
			executorSessionId,
			query: QUERY,
			pass:
				member.complete &&
				admin.complete &&
				member.memberControlAuthorized &&
				admin.memberControlAuthorized &&
				staffHidden(member) &&
				(staffExpected
					? admin.platformNamespacePresent &&
						admin.checks.every(
							(check) =>
								check.inPlatformNamespace && check.authorizedInProjection,
						)
					: staffHidden(admin)),
			roles: [member, admin],
		};
	}

	return async (...args: unknown[]) => {
		if (args.length > 0)
			throw new Error("discover.verify_role_visibility takes no arguments");
		return (receipt ??= run());
	};
}
