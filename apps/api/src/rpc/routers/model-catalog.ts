import { isLocalDemoProject } from "@tedix/auth/local-demo";
import { implement } from "@orpc/server";
import { modelCatalogContract } from "@tedix/api-contract/contracts/model-catalog";
import {
	chatOnlyModelRefs,
	localModelConfig,
	localModelRef,
} from "@tedix/api-contract/schemas/local-model";
import {
	getTediById,
	getTediByIdForOrganization,
} from "@tedix/db/queries/tedi-reads";
import { isPlatformAdmin } from "@tedix/auth/types";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { buildModelCatalogProjection } from "../../services/model-catalog-projection";
import { withCreditPrices } from "../../services/model-credit-prices";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

const os = implement(modelCatalogContract).$context<BaseContext>();

/**
 * The one contract-backed model catalog. Like `runtimeEntitlements.get`, this
 * handler deliberately reuses the helpers the ENFORCING path reads — so what an
 * operator sees is what admission enforces, never a parallel read with its own
 * semantics.
 *
 * Guarded on the same two planes as the rest of the tenant OS read surface:
 * Descope `os:read` for humans plus the `apps:read`
 * machine scope. The per-tedi scope adds a second, independent binding — the
 * tedi must resolve inside the caller's organization (or the caller must be a
 * platform admin), and the projection is then scoped to the TEDI's organization
 * so a cross-org platform-admin read never mixes the caller's entitlement with
 * another tenant's tedi.
 */
const list = os.list
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const callerOrgId = context.organizationId;
		let tedi = null;
		let organizationId = callerOrgId;
		if (input.tediId) {
			tedi = isPlatformAdmin(context.user)
				? await getTediById(context.db, input.tediId)
				: await getTediByIdForOrganization(
						context.db,
						input.tediId,
						callerOrgId,
					);
			if (!tedi) {
				throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
			}
			// Scope every canonical read to the tedi's OWN organization: its
			// entitlement and org-scope tier ceiling are what gate its inference.
			organizationId = tedi.organizationId;
		}
		const localStack =
			context.env.ENVIRONMENT === "development" &&
			isLocalDemoProject(context.env.DESCOPE_PROJECT_ID);
		const local = localStack ? localModelConfig(context.env) : null;
		// A local copy runs models on this computer or on Workers AI. It binds
		// Workers AI only when that was chosen.
		if (localStack && !local && !context.env.AI) {
			return {
				catalogVersion: 0,
				models: [],
				selections: [],
				wiredProviders: [],
				routing: {
					slot: "chat" as const,
					modelRef: null,
					selectedBy: null,
					detail: "The model catalog is unavailable in the local stack.",
					allowed: null,
					selectable: null,
					deniedBy: null,
				},
			};
		}
		const projection = await buildModelCatalogProjection({
			db: context.db,
			env: context.env,
			organizationId,
			// Local models are not among a tedi's enabled cloud providers.
			tedi: local ? null : tedi,
			includeDenied: input.includeDenied,
		});
		if (local) {
			// Offer what this computer's model server can run a tedi on.
			const chatOnly = new Set(await chatOnlyModelRefs(context.env));
			const usable = new Set(
				local.ids.map(localModelRef).filter((ref) => !chatOnly.has(ref)),
			);
			return {
				...projection,
				models: projection.models.filter(({ ref }) => usable.has(ref)),
			};
		}
		return {
			...projection,
			models: await withCreditPrices(
				context.db,
				organizationId,
				projection.models,
			),
		};
	});

const listProviderModels = os.listProviderModels
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { loadModelsDevCatalog } =
			await import("../../services/models-dev-catalog");
		return loadModelsDevCatalog(coreQueryDb(context.env), input.providers);
	});

export const modelCatalogContractRouter = os.router({
	list,
	listProviderModels,
});
