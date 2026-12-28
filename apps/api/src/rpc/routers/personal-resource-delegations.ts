import { implement } from "@orpc/server";
import { personalResourceDelegationsContract } from "@tedix/api-contract/contracts/personal-resource-delegations";
import {
	createPersonalResourceDelegation,
	listPersonalResourceDelegations,
	revokePersonalResourceDelegation,
} from "@tedix/db/queries/personal-resource-delegations";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import { requirePersonalDelegationOwner } from "../../services/personal-resource-delegation-authority";
import { preparePersonalResourceDelegation } from "../../services/personal-resource-delegation-consent";
import { createPersonalDelegationLapseCheck } from "../../services/personal-resource-delegation-lapse";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";
import { osAudit } from "../os-audit";
import { PERSONAL_RESOURCE_DELEGATIONS_AUDIT } from "../settings-audit";

const os = implement(
	personalResourceDelegationsContract,
).$context<BaseContext>();
const authed = os
	.use(withAuth)
	.use(
		osAudit(
			PERSONAL_RESOURCE_DELEGATIONS_AUDIT,
			personalResourceDelegationsContract,
		),
	);
function project(row: PersonalResourceDelegationRow) {
	const {
		accountSubject: _subject,
		grantFingerprint: _fingerprint,
		...publicRow
	} = row;
	return publicRow;
}
export const personalResourceDelegationsRouter = os.router({
	create: authed.create
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Only an authenticated personal account owner with active organization membership may manage their own consent records",
				},
				"connections.read",
			),
		)
		.handler(async ({ context, input }) =>
			project(
				await createPersonalResourceDelegation(
					context.db,
					await preparePersonalResourceDelegation(context, input),
				),
			),
		),
	list: authed.list
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Only an authenticated personal account owner with active organization membership may manage their own consent records",
				},
				"connections.read",
			),
		)
		.handler(async ({ context, input }) => {
			const owner = await requirePersonalDelegationOwner(context);
			const rows = await listPersonalResourceDelegations(context.db, {
				...owner,
				limit: input.limit,
			});
			const check = createPersonalDelegationLapseCheck(context, owner);
			const now = Date.now();
			return Promise.all(
				rows.map(async (row) => ({
					...project(row),
					// A revoked or expired consent has ended; only the rest can lapse.
					lapsed:
						!row.revokedAt &&
						Date.parse(row.expiresAt) > now &&
						(await check.lapse(row)) !== null,
				})),
			);
		}),
	revoke: authed.revoke
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Only an authenticated personal account owner with active organization membership may manage their own consent records",
				},
				"connections.read",
			),
		)
		.handler(async ({ context, input }) => {
			const owner = await requirePersonalDelegationOwner(context);
			const row = await revokePersonalResourceDelegation(context.db, {
				...owner,
				id: input.id,
				revokedAt: new Date().toISOString(),
			});
			if (!row)
				throw createError(ErrorCodes.NOT_FOUND, "Personal consent not found");
			return project(row);
		}),
});
