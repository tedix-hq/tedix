import { isPlatformPrincipal } from "@tedix/auth/types";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { inventoryOwnerDeletion } from "../../services/deletion-inventory";
import { purgeOrganizationStorage } from "../../services/organization-storage-purge";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { authedOrganizationsOs } from "./organizations-base";

export const purgeOrganizationStorageContract =
	authedOrganizationsOs.purgeStorage
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			if (!isPlatformPrincipal(context))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Platform authority is required",
				);
			const org = await getOrganizationById(context.db, input.organizationId);
			if (!org)
				throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
			return purgeOrganizationStorage(context, org.id);
		});

export const inventoryOrganizationDeletion =
	authedOrganizationsOs.inventoryDeletion
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			if (!isPlatformPrincipal(context)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Platform authority is required",
				);
			}
			const org = await getOrganizationById(context.db, input.organizationId);
			if (!org) {
				throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
			}
			return inventoryOwnerDeletion(
				context,
				{ kind: "organization", organizationId: org.id },
				input.operationId,
			);
		});
