import { getPortableWebMcpToolAdmissions } from "@tedix/db/queries/app-gating";
import {
	getProviderInstallationById,
	listProviderPortableWebMcpConfigurations,
	publishProviderPortableWebMcpProfile,
} from "@tedix/db/queries/provider-installations";
import {
	admitPortableWebMcpProfile,
	PORTABLE_REJECTION_REASONS,
	publicPortableWebMcpInputSchema,
} from "../../../services/portable-webmcp-profile";
import { requireOrgId } from "../../org-scope";
import { AUTHZ, authedTedisOs, createError, ErrorCodes } from "./helpers";

export const validatePortableWebMcpProfileProcedure =
	authedTedisOs.validatePortableWebMcpProfile
		.use(AUTHZ.appsRead)
		.handler(async ({ input, context }) => {
			const installation = await getProviderInstallationById(context.db, {
				organizationId: requireOrgId(context),
				installationId: input.installationId,
			});
			if (!installation) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider installation not found",
				);
			}
			const admission = admitPortableWebMcpProfile({
				profile: input.profile,
				hostTenantNamespace: installation.hostTenantNamespace,
				catalogTools: await getPortableWebMcpToolAdmissions(
					context.db,
					installation.providerAppId,
				),
			});
			return {
				valid: admission.diagnostics.every(
					(diagnostic) => diagnostic.status === "admitted",
				),
				admittedCallables: admission.diagnostics.flatMap((diagnostic) =>
					diagnostic.status === "admitted" ? [diagnostic.callable] : [],
				),
				diagnostics: admission.diagnostics,
			};
		});

export const listPortableWebMcpConfigurationsProcedure =
	authedTedisOs.listPortableWebMcpConfigurations
		.use(AUTHZ.appsRead)
		.handler(async ({ context }) => {
			const configurations = await listProviderPortableWebMcpConfigurations(
				context.db,
				requireOrgId(context),
			);
			return await Promise.all(
				configurations.map(async (configuration) => {
					const catalogTools = await getPortableWebMcpToolAdmissions(
						context.db,
						configuration.providerAppId,
					);
					const admission = admitPortableWebMcpProfile({
						profile: configuration.profile ?? undefined,
						hostTenantNamespace: configuration.hostTenantNamespace,
						catalogTools,
					});
					const rejected = admission.diagnostics.filter(
						(item) => item.status === "rejected",
					);
					const admittedToolCount =
						admission.diagnostics.length - rejected.length;
					return {
						...configuration,
						activation: {
							status: !configuration.profile
								? ("unconfigured" as const)
								: rejected.length > 0 || !admission.profile
									? ("blocked" as const)
									: ("ready" as const),
							routeCount: admission.profile?.routes.length ?? 0,
							admittedToolCount,
							rejectedToolCount: rejected.length,
							reasonCodes: !configuration.profile
								? ["profile_missing" as const]
								: [...new Set(rejected.flatMap((item) => item.reason ?? []))],
						},
						eligibleTools: catalogTools
							.filter(
								(tool) =>
									tool.writeCapability === "read" ||
									tool.writeCapability === "write",
							)
							.map((tool) => ({
								toolId: tool.toolId,
								callable: `${configuration.hostTenantNamespace}.${tool.toolId}`,
								title: tool.title,
								description: tool.description,
								inputSchema: publicPortableWebMcpInputSchema(
									tool.inputSchema,
									configuration.hostTenantArgument,
								),
								writeCapability: tool.writeCapability as "read" | "write",
							})),
					};
				}),
			);
		});

export const publishPortableWebMcpProfileProcedure =
	authedTedisOs.publishPortableWebMcpProfile
		.use(AUTHZ.appsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const installation = await getProviderInstallationById(context.db, {
				organizationId,
				installationId: input.installationId,
			});
			if (!installation)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider installation not found",
				);
			const admission = admitPortableWebMcpProfile({
				profile: input.profile,
				hostTenantNamespace: installation.hostTenantNamespace,
				catalogTools: await getPortableWebMcpToolAdmissions(
					context.db,
					installation.providerAppId,
				),
			});
			const rejected = admission.diagnostics.filter(
				(item) => item.status === "rejected",
			);
			// Name each callable and why: a profile that lists a tool the
			// installation gateway does not mount would otherwise be signed into
			// every session and fail there on every turn.
			if (rejected.length)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Portable WebMCP profile names tools this installation cannot run: ${rejected
						.map(
							({ callable, reason }) =>
								`${callable} (${PORTABLE_REJECTION_REASONS[reason ?? "tool_unavailable"]})`,
						)
						.join("; ")}`,
				);
			const result = await publishProviderPortableWebMcpProfile(context.db, {
				providerOrganizationId: organizationId,
				installationId: input.installationId,
				expectedRevision: input.expectedRevision,
				profile: input.profile,
				changeSummary: input.changeSummary,
				publishedBy:
					context.user?.sub ??
					context.apiKey?.id ??
					context.authType ??
					"provider",
			});
			if (result === "conflict")
				throw createError(ErrorCodes.CONFLICT, "Profile revision changed");
			if (!result)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider installation not found",
				);
			// Publishing a tool is what a provider does to make it usable, so the
			// gateway converges here. Without this, admission and mounting drift
			// apart and a ticked, published tool is silently uncallable.
			const { ensureProviderInstallationGateway } =
				await import("../../../services/provider-installation-gateway");
			await ensureProviderInstallationGateway(context, installation);
			return {
				installationId: result.installationId,
				revision: result.revision,
				profile: result.profile!,
			};
		});
