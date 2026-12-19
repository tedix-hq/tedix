import { implement } from "@orpc/server";
import { tediAppAssignmentsContract } from "@tedix/api-contract/contracts/tedi-app-assignments";
import type {
	AppFgaRelation,
	TediAppAssignment,
	TediFgaRelation,
} from "@tedix/api-contract/schemas/tedi-app-assignments";
import {
	getAppObservers,
	getAppOperators,
	getAssignedAppRoles,
} from "@tedix/auth/fga";
import {
	queryAppRelations,
	queryTediRelations,
} from "@tedix/auth/fga-relation-queries";
import { getAppById } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { getMgmtClient } from "./assignment-aih-sync";

const assignmentsOs = implement(
	tediAppAssignmentsContract,
).$context<BaseContext>();
const authedOs = assignmentsOs.use(withAuth);

export async function loadCurrentAssignmentsForTedi(
	context: BaseContext,
	orgId: string,
	tediId: string,
): Promise<{
	tedi: NonNullable<Awaited<ReturnType<typeof getTediById>>>;
	current: TediAppAssignment[];
}> {
	const tedi = await getTediById(context.db, tediId);
	if (!tedi || tedi.organizationId !== orgId) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}

	const orgApps = await getAppsByOrganization(context.db, orgId);
	const now = new Date().toISOString();
	if (!tedi.descopeUserId || orgApps.length === 0) {
		return { tedi, current: [] };
	}

	const mgmt = getMgmtClient(context);
	const rolesByAppId = await getAssignedAppRoles(
		mgmt,
		tedi.descopeUserId,
		orgApps.map((app) => app.id),
	);

	const current = orgApps
		.filter((app) => rolesByAppId[app.id])
		.map((app) => ({
			id: `fga:${tedi.id}:${app.id}`,
			organizationId: orgId,
			appId: app.id,
			tediId: tedi.id,
			role: rolesByAppId[app.id]!,
			assignedBy: null,
			createdAt: String(tedi.createdAt ?? now),
			updatedAt: String(tedi.updatedAt ?? now),
		}));

	return { tedi, current };
}

/**
 * List tedis assigned to an app.
 * Uses FGA whoCanAccess to find operators, then enriches with tedi data from D1.
 */
export const listByApp = authedOs.listByApp
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const app = await getAppById(context.db, input.appId);
		if (!app || app.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}

		const mgmt = getMgmtClient(context);
		const orgTedis = await getTedisByOrganization(context.db, orgId);
		const candidateDescopeIds = orgTedis
			.filter(
				(t): t is typeof t & { descopeUserId: string } => !!t.descopeUserId,
			)
			.map((t) => t.descopeUserId);
		const [operatorDescopeIds, observerDescopeIds] = await Promise.all([
			getAppOperators(mgmt, app.id, candidateDescopeIds),
			getAppObservers(mgmt, app.id, candidateDescopeIds),
		]);
		const roleByDescopeId = new Map<string, "operator" | "observer">();
		for (const descopeUserId of observerDescopeIds) {
			roleByDescopeId.set(descopeUserId, "observer");
		}
		for (const descopeUserId of operatorDescopeIds) {
			roleByDescopeId.set(descopeUserId, "operator");
		}
		const now = new Date().toISOString();
		const data = orgTedis
			.filter((t) => t.descopeUserId && roleByDescopeId.has(t.descopeUserId))
			.map((t) => ({
				id: `fga:${t.id}:${app.id}`,
				organizationId: orgId,
				appId: app.id,
				tediId: t.id,
				role: roleByDescopeId.get(t.descopeUserId!) ?? "observer",
				assignedBy: null as string | null,
				createdAt: String(t.createdAt ?? now),
				updatedAt: String(t.updatedAt ?? now),
			}));

		return { data };
	});

/**
 * List apps assigned to a tedi.
 */
export const listByTedi = authedOs.listByTedi
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const { current } = await loadCurrentAssignmentsForTedi(
			context,
			orgId,
			input.tediId,
		);
		return { data: current };
	});

/**
 * Publish the raw FGA relations held ON an app.
 *
 * Guard: `AUTHZ.tedisRead`, the same guard as `listByApp`/`listByTedi`.
 * Deliberate, not copied. The facts here are the tedi↔app authorization facts
 * those two already publish under that guard, so a stricter guard on the raw
 * view would be theatre while the derived view stays open, and a looser one
 * (`apps:read`) would widen an authorization-plane read. The tenancy boundary
 * is the org-ownership check below, not the guard: relations are org-scoped
 * only because the app is, so the app must be proven org-owned BEFORE Descope
 * is queried — `resourceRelations` itself is project-wide and knows nothing
 * about tenants.
 */
export const listFgaRelationsByApp = authedOs.listFgaRelationsByApp
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const app = await getAppById(context.db, input.appId);
		if (!app || app.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}

		const mgmt = getMgmtClient(context);
		// Throws when Descope cannot answer, rather than reporting zero
		// relations. "Nobody can operate this app" must never be produced by an
		// outage — see `queryAppRelations`.
		const relations = await queryAppRelations(mgmt, app.id);

		// Retired tedis included on purpose: a retired tedi still holding
		// operator is live authority nobody is operating, and it is the finding
		// most worth naming. Excluding them would silently demote it to an
		// anonymous `unresolvedTargetCount`.
		const orgTedis = await getTedisByOrganization(context.db, orgId, {
			includeRetired: true,
		});
		const tediByDescopeId = new Map(
			orgTedis
				.filter(
					(t): t is typeof t & { descopeUserId: string } => !!t.descopeUserId,
				)
				.map((t) => [t.descopeUserId, t] as const),
		);

		let unresolvedTargetCount = 0;
		const data: AppFgaRelation[] = relations.map((relation) => {
			const tedi = relation.target
				? tediByDescopeId.get(relation.target)
				: undefined;
			if (!tedi) unresolvedTargetCount++;
			return {
				namespace: relation.namespace,
				relation: relation.relationDefinition,
				target: relation.target ?? null,
				tediId: tedi?.id ?? null,
				tediSlug: tedi?.slug ?? null,
				tediRetired: tedi ? Boolean(tedi.retiredAt) : null,
			};
		});

		return {
			appId: app.id,
			appSlug: app.slug,
			checkedAt: new Date().toISOString(),
			relations: data,
			unresolvedTargetCount,
		};
	});

/**
 * Publish the raw FGA relations a tedi holds.
 *
 * Same guard and same reasoning as `listFgaRelationsByApp`; here the tenancy
 * boundary is the tedi's org ownership plus the org-app filter below, because
 * `targetsRelations` answers for the whole project.
 */
export const listFgaRelationsByTedi = authedOs.listFgaRelationsByTedi
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const tedi = await getTediById(context.db, input.tediId);
		if (!tedi || tedi.organizationId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		}
		if (!tedi.descopeUserId) {
			// `queryTediRelations` short-circuits an empty target list to `[]`
			// without calling Descope, so falling through here would answer "this
			// tedi holds no relations" for a tedi nobody ever asked about — the
			// same clean-looking non-answer this endpoint exists to rule out. A
			// missing identity is a known data state, not a retryable server fault.
			throw createError(
				ErrorCodes.PRECONDITION_FAILED,
				"Tedi has no Descope identity — run auth migration",
			);
		}

		const mgmt = getMgmtClient(context);
		const relations = await queryTediRelations(mgmt, [tedi.descopeUserId]);

		const orgApps = await getAppsByOrganization(context.db, orgId);
		const appById = new Map(orgApps.map((app) => [app.id, app] as const));

		let unresolvedRelationCount = 0;
		const data: TediFgaRelation[] = [];
		for (const relation of relations) {
			const app = appById.get(relation.resource);
			if (!app) {
				// The resource is not an app this organization owns, so its ID
				// belongs to another tenant. Counted, never echoed — see
				// `TediFgaRelationsSchema.unresolvedRelationCount`.
				unresolvedRelationCount++;
				continue;
			}
			data.push({
				namespace: relation.namespace,
				relation: relation.relationDefinition,
				appId: app.id,
				appSlug: app.slug,
			});
		}

		return {
			tediId: tedi.id,
			descopeUserId: tedi.descopeUserId,
			checkedAt: new Date().toISOString(),
			relations: data,
			unresolvedRelationCount,
		};
	});
