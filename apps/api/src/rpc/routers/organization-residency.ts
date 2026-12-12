import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { osAudit } from "../os-audit";
import { ORGANIZATION_SETTINGS_AUDIT } from "../settings-audit";

import { implement } from "@orpc/server";
import { organizationsContract } from "@tedix/api-contract/contracts/organizations";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import {
	getOrganizationResidencyPolicy,
	setOrganizationResidencyPolicy,
	listResidencyProviders,
	publishResidencyProvider,
} from "@tedix/db/queries/data-residency";
import {
	getMemberByUserId,
	getMemberByCanonicalUserId,
} from "@tedix/db/queries/organization-members";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { type BaseContext } from "../orpc";
import { requireOrgId } from "../org-scope";
import { allowedResidencyProviders } from "../../services/data-residency";

function primaryResidencyDb(context: BaseContext) {
	return !isD1CoreStore(context.env) || context.env.DB
		? coreDb(context.env)
		: context.db;
}

const os = implement(organizationsContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(ORGANIZATION_SETTINGS_AUDIT));
export const getDataResidency = os.getDataResidency
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		const db = primaryResidencyDb(context);
		const policy = (await getOrganizationResidencyPolicy(
			db,
			requireOrgId(context),
		)) ?? {
			mode: "unrestricted" as const,
			revision: 0,
			updatedAt: null,
			updatedBy: null,
		};
		if (!input.includeAllowedProviders) return policy;
		const members = await listResidencyProviders(db);
		return {
			...policy,
			allowedProviders: allowedResidencyProviders(
				members,
				policy.mode,
				Date.now(),
			),
		};
	});
export const setDataResidency = os.setDataResidency
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		if (context.authType !== "user" || !context.user?.sub)
			throw baseErrorConstructors.FORBIDDEN({
				message:
					"An organization owner or administrator must change data residency",
			});
		const member = context.userId
			? await getMemberByCanonicalUserId(
					primaryResidencyDb(context),
					organizationId,
					context.userId,
				)
			: await getMemberByUserId(
					primaryResidencyDb(context),
					organizationId,
					context.user.sub,
				);
		if (
			member?.status !== "active" ||
			!["owner", "admin"].includes(member.role)
		)
			throw baseErrorConstructors.FORBIDDEN({
				message:
					"An active organization owner or administrator must change data residency",
			});
		try {
			return await setOrganizationResidencyPolicy(context.db, {
				...input,
				organizationId,
				actorId: context.userId ?? context.user.sub,
				now: new Date().toISOString(),
			});
		} catch (error) {
			if (
				error instanceof Error &&
				error.message === "Residency policy revision conflict"
			)
				throw baseErrorConstructors.CONFLICT({
					message: "Data residency changed. Reload the setting and retry.",
				});
			throw error;
		}
	});
export const listResidencyProviderCatalog = os.listResidencyProviderCatalog
	.use(AUTHZ.platformAdmin)
	.handler(({ context }) =>
		listResidencyProviders(primaryResidencyDb(context)),
	);
export const publishResidencyProviderVersion =
	os.publishResidencyProviderVersion
		.use(AUTHZ.platformAdmin)
		.handler(({ context, input }) => {
			const actorId = context.userId ?? context.user?.sub ?? context.apiKey?.id;
			if (!actorId)
				throw baseErrorConstructors.FORBIDDEN({
					message:
						"An attributable platform principal must publish residency provider evidence",
				});
			return publishResidencyProvider(
				context.db,
				input,
				actorId,
				new Date().toISOString(),
			);
		});
