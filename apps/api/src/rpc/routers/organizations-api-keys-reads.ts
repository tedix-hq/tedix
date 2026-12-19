import {
	getExpiringKeys,
	listApiKeysPage,
} from "@tedix/db/queries/api-keys/reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { auditedApiKeysOs } from "./organizations-api-keys-base";
import { mapApiKey, mapListedApiKey } from "./organizations-api-keys-mappers";
import { requireOrganizationAccess } from "./organizations-base";

export const listApiKeysContract = auditedApiKeysOs.listApiKeys
	.use(AUTHZ.apiKeysAdmin)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, status, environment, limit, offset } = input;

		requireOrganizationAccess(context, organizationId);

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		const { data: keys, total } = await listApiKeysPage(db, organizationId, {
			status,
			environment,
			limit,
			offset,
		});

		return {
			data: keys.map(mapListedApiKey),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + keys.length < total,
			},
		};
	});

export const getExpiringKeysContract = auditedApiKeysOs.getExpiringKeys
	.use(AUTHZ.apiKeysAdmin)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, withinDays } = input;

		requireOrganizationAccess(context, organizationId);

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		const keys = await getExpiringKeys(db, organizationId, withinDays);
		return {
			data: keys.map((key) => ({
				...mapApiKey(key),
				warningType: key.warningType,
			})),
		};
	});
