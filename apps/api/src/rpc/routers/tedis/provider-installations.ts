import {
	getProviderInstallation,
	getProviderInstallationById,
	setProviderInstallationPaused,
} from "@tedix/db/queries/provider-installations";
import { AUTHZ, authedTedisOs, createError, ErrorCodes } from "./helpers";
import { provisionInstallation } from "./provider-installation-provisioning";

export const provisionProviderInstallationProcedure =
	authedTedisOs.provisionProviderInstallation
		.use(AUTHZ.platformAdmin)
		.handler(({ input, context }) => provisionInstallation(context, input));

export const getProviderInstallationProcedure =
	authedTedisOs.getProviderInstallation
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			const row = await getProviderInstallation(context.db, input);
			if (!row)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider installation not found",
				);
			return row;
		});

export const setProviderInstallationPausedProcedure =
	authedTedisOs.setProviderInstallationPaused
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			if (
				!(await getProviderInstallationById(context.db, {
					organizationId: input.providerOrganizationId,
					installationId: input.installationId,
				}))
			) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider installation not found",
				);
			}
			const row = await setProviderInstallationPaused(context.db, {
				organizationId: input.providerOrganizationId,
				installationId: input.installationId,
				paused: input.paused,
			});
			if (!row)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider installation not found",
				);
			return row;
		});
