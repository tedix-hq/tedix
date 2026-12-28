/** Human-owned Purpose Charter and compact owner-attention brief. */

import { implement } from "@orpc/server";
import { organizationPurposeContract } from "@tedix/api-contract/contracts/organization-purpose";
import {
	createPurposeCharterRevision,
	getActivePurposeCharter,
	listPurposeCharterRevisions,
} from "@tedix/db/queries/organization-purpose/charter-revisions";
import { getOrganizationOwnerBrief } from "@tedix/db/queries/organization-purpose/owner-brief";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { ORGANIZATION_PURPOSE_AUDIT } from "../settings-audit";

const purposeOs = implement(
	organizationPurposeContract,
).$context<BaseContext>();
const authOs = purposeOs
	.use(withAuth)
	.use(osAudit(ORGANIZATION_PURPOSE_AUDIT, organizationPurposeContract));

const getActive = authOs.getActive
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => ({
		charter:
			(await getActivePurposeCharter(context.db, requireOrgId(context))) ??
			null,
	}));

const listRevisions = authOs.listRevisions
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => ({
		data: await listPurposeCharterRevisions(
			context.db,
			requireOrgId(context),
			input.limit,
		),
	}));

const createRevision = authOs.createRevision
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) =>
		createPurposeCharterRevision(context.db, {
			id: crypto.randomUUID(),
			orgId: requireOrgId(context),
			...input,
			createdByUserId: context.user?.sub ?? null,
			createdAt: new Date().toISOString(),
		}),
	);

const getOwnerBrief = authOs.getOwnerBrief
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		const brief = await getOrganizationOwnerBrief(context.db, {
			orgId: requireOrgId(context),
			now: new Date().toISOString(),
			outcomeWindowDays: input.outcomeWindowDays,
		});
		return brief;
	});

export const organizationPurposeContractRouter = purposeOs.router({
	getActive,
	listRevisions,
	createRevision,
	getOwnerBrief,
});
