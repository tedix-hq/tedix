import {
	getDescopeManagement,
	isLocalWithoutDescope,
} from "../../../lib/descope-management";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
	recordConnectionProviderRegistration,
	setConnectionProviderAccountMode,
} from "@tedix/db/queries/connection-providers";
import { requireOrgId } from "../../org-scope";
import { authedOs } from "./policy-resolution";
import { requireDcrException } from "./provider-dcr";
import {
	readConnectionProviders,
	readProviderSettingsAudit,
} from "./provider-read";
import { inferOAuthRegistrationMode, stringOrNull } from "./url-and-scopes";

export const listProviders = authedOs.listProviders
	.use(AUTHZ.appsRead)
	.handler(({ context }) => {
		if (isLocalWithoutDescope(context.env)) {
			requireOrgId(context);
			return { data: [] };
		}
		return readConnectionProviders(context);
	});

export const setProviderAccountMode = authedOs.setProviderAccountMode
	.use(AUTHZ.integrationAppsWrite)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const provider = (await readConnectionProviders(context)).data.find(
			(item) => item.appId === input.appId,
		);
		if (!provider)
			throw createError(ErrorCodes.NOT_FOUND, "Connection provider not found");
		if (!provider.availableAccountModes.includes(input.accountMode))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Provider sign-in supports only one account per owner",
			);
		const previousAccountMode = provider.accountMode;
		await setConnectionProviderAccountMode(context.db, {
			organizationId,
			providerId: input.appId,
			accountMode: input.accountMode,
		});
		if (previousAccountMode !== input.accountMode) {
			const { actorId, actorType, actorMetadata } = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId,
				actorId,
				actorType,
				action: "connection.provider_account_mode_changed",
				resourceType: "connection_provider",
				resourceId: input.appId,
				metadata: {
					...actorMetadata,
					providerId: input.appId,
					previousAccountMode,
					accountMode: input.accountMode,
				},
			});
		}
		return { appId: input.appId, accountMode: input.accountMode };
	});

export const auditProviderSettings = authedOs.auditProviderSettings
	.use(AUTHZ.platformAdmin)
	.handler(({ context, input }) => readProviderSettingsAudit(context, input));

/**
 * Backfill for providers provisioned before registration provenance was
 * recorded. The claimed provenance must match the live Descope app: a
 * Descope-managed DCR app is dcr_managed, the shared CIMD client is cimd,
 * and a stored static client is either pre_registered or dcr_direct (the
 * direct DCR fallback stores its client as static). A DCR provenance needs
 * a fresh exception under the same rules as provisioning.
 */
export const recordProviderRegistration = authedOs.recordProviderRegistration
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(
			context,
			"the registration audit record",
		);
		const client = getDescopeManagement(context.env, true);
		const [appsResponse, providers] = await Promise.all([
			client.management.outboundApplication.loadAllApplications(),
			listConnectionProviders(context.db),
		]);
		if (!appsResponse.ok || !appsResponse.data)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Connection providers could not be verified",
			);
		const app = appsResponse.data.find((item) => item.id === input.appId) as
			| Record<string, unknown>
			| undefined;
		if (!app)
			throw createError(ErrorCodes.NOT_FOUND, "Connection provider not found");
		const observed = inferOAuthRegistrationMode(app);
		const allowed: Record<string, readonly string[]> = {
			cimd: ["cimd"],
			dcr: ["dcr_managed"],
			pre_registered: ["pre_registered", "dcr_direct"],
		};
		if (!observed || !allowed[observed]?.includes(input.provenance))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The Descope app is ${observed ?? "not an OAuth provider"}, which does not match ${input.provenance}`,
			);
		const dcr =
			input.provenance === "dcr_managed" || input.provenance === "dcr_direct";
		if (!dcr && input.dcrException)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a Dynamic Client Registration provenance carries an exception",
			);
		const dcrException = dcr
			? requireDcrException({
					providerId: input.appId,
					exception: input.dcrException,
					recordedBy: context.descopeUserId ?? context.user?.sub ?? null,
				})
			: null;
		const template = buildConnectionProviderMaps(providers).byDescopeAppId.get(
			input.appId,
		);
		const providerId = template?.id ?? input.appId;
		await recordConnectionProviderRegistration(context.db, {
			id: providerId,
			provenance: input.provenance,
			dcrException,
			name: template?.name ?? stringOrNull(app.name) ?? input.appId,
		});
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "connection_provider.registration_recorded",
			resourceType: "connection_provider",
			resourceId: providerId,
			metadata: {
				...actor.actorMetadata,
				appId: input.appId,
				provenance: input.provenance,
				dcrExceptionRecorded: dcrException !== null,
				dcrReviewBy: dcrException?.reviewBy ?? null,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
		return {
			appId: input.appId,
			providerId,
			provenance: input.provenance,
			dcrReviewBy: dcrException?.reviewBy ?? null,
		};
	});
