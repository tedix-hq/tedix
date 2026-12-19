import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	evaluateEmbeddedWidgetAccess,
	providerWidgetTediSelection,
	readEmbeddedTurnQuota,
	readEmbeddedWidgetAccess,
} from "@tedix/api-contract/schemas/embedded-widget-access";
import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { trackWidgetEvent } from "@tedix/db/queries/analytics";
import { getPortableWebMcpToolAdmissions } from "@tedix/db/queries/app-gating";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { resolveActiveProviderInstallation } from "@tedix/db/queries/provider-installations";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { resolveEmbeddedTediSelection } from "../../../services/embedded-tedi-selection";
import {
	admitPortableWebMcpProfile,
	resolveProviderRouteAssertion,
} from "../../../services/portable-webmcp-profile";
import { withExactApiKeyScope } from "../../orpc-authorization";
import { issueEmbeddedSession } from "./gateway";
import { authedTedisOs, createError, ErrorCodes } from "./helpers";

const exchangeEmbeddedInstallation =
	authedTedisOs.createEmbeddedProviderSession.use(
		withExactApiKeyScope("embedded:session"),
	);

// Read-only host bootstrap: no session or usage event.
export const getEmbeddedProviderAvailabilityProcedure =
	authedTedisOs.getEmbeddedProviderAvailability
		.use(withExactApiKeyScope("embedded:session"))
		.handler(async ({ input, context }) => {
			if (!context.organizationId || !context.apiKey?.id)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Authenticated provider identity is required",
				);
			const installation = await resolveActiveProviderInstallation(context.db, {
				providerOrganizationId: context.organizationId,
				providerApiKeyId: context.apiKey.id,
				externalTenantId: input.externalTenantId,
			});
			if (!installation) return { enabled: false };
			return {
				enabled: evaluateEmbeddedWidgetAccess(
					{
						status: installation.status,
						...readEmbeddedWidgetAccess(installation.provenance),
					},
					input.hostUserId,
				).allowed,
			};
		});

export const createEmbeddedProviderSessionProcedure =
	exchangeEmbeddedInstallation.handler(async ({ input, context }) => {
		const providerOrganizationId = context.organizationId;
		const providerApiKeyId = context.apiKey?.id;
		if (!providerOrganizationId || !providerApiKeyId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Authenticated provider installation identity is required",
			);
		}
		const installation = await resolveActiveProviderInstallation(context.db, {
			providerOrganizationId,
			providerApiKeyId,
			externalTenantId: input.externalTenantId,
		});
		if (!installation) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"No active embedded Tedi installation exists for this provider tenant",
			);
		}
		// This is persisted provider-installation policy, never a browser/session
		// request toggle. Existing hosts keep their current session contract until
		// their authenticated backend is migrated to route assertions.
		if (
			installation.provenance?.portableRouteAssertionRequired === true &&
			!input.portableRouteAssertion
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This installation requires a provider route assertion",
			);

		const access = evaluateEmbeddedWidgetAccess(
			{
				status: installation.status,
				...readEmbeddedWidgetAccess(installation.provenance),
			},
			input.hostUserId,
		);
		if (!access.allowed)
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Embedded assistant access denied: ${access.reason}`,
			);

		const organizationId = installation.customerOrganizationId;
		const { tedi, tediSelection } = await resolveEmbeddedTediSelection(
			context,
			organizationId,
			providerWidgetTediSelection(installation),
			input.selectedTediId,
		);

		if (tedi.organizationId !== organizationId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Worker does not belong to this installation organization",
			);

		const [workspace, providerOrganization, providerApp] = await Promise.all([
			getOsWorkspace(context.db, {
				organizationId: installation.customerOrganizationId,
				workspaceId: installation.primaryWorkspaceId,
			}),
			getOrganizationById(context.db, installation.providerOrganizationId),
			getAppByIdForOrganization(
				context.db,
				installation.providerAppId,
				installation.providerOrganizationId,
			),
		]);
		const published = installation.provenance?.portableWebMcp as
			| { profile?: PortableWebMcpProfile; revision?: number }
			| undefined;
		const webMcpProfile =
			published?.profile ??
			providerOrganization?.metadata?.tediWidget?.webMcpProfile;
		const portableAdmission = admitPortableWebMcpProfile({
			profile: webMcpProfile,
			hostTenantNamespace: installation.hostTenantNamespace,
			catalogTools: webMcpProfile
				? await getPortableWebMcpToolAdmissions(
						context.db,
						installation.providerAppId,
					)
				: [],
		});
		const rejectedPortableTools = portableAdmission.diagnostics.filter(
			(item) => item.status === "rejected",
		);
		if (webMcpProfile && rejectedPortableTools.length) {
			const profileRevision =
				published?.profile && published.revision
					? published.revision
					: await sha256Hex(JSON.stringify(webMcpProfile));
			const details = {
				installationId: installation.id,
				profileRevision,
				rejected: rejectedPortableTools.map(({ callable, reason }) => ({
					callable,
					reason,
				})),
			};
			// The conditional put elects one reporter even across concurrent isolates.
			// If storage is unavailable, keep the diagnostic and the embedded session.
			const receipt = await context.env.TEDI_R2_BUCKET.put(
				`portable-webmcp/rejections/${installation.id}/${profileRevision}`,
				JSON.stringify(details),
				{ onlyIf: { etagDoesNotMatch: "*" } },
			).catch(() => undefined);
			if (receipt !== null)
				console.error("Portable WebMCP profile tools were rejected", details);
		}
		const selectedPortableRoute = input.portableRouteAssertion
			? resolveProviderRouteAssertion(
					portableAdmission.profile,
					input.portableRouteAssertion,
				)
			: null;
		if (input.portableRouteAssertion && !selectedPortableRoute)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Provider route assertion does not match an admitted route and target",
			);
		if (!workspace || workspace.status !== "active") {
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Embedded Tedi installation workspace is unavailable",
				data: { reason: "workspace_unavailable", retryable: true },
			});
		}
		if (!tedi || tedi.status !== "active" || tedi.retiredAt) {
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Embedded Tedi installation worker is unavailable",
				data: { reason: "worker_unavailable", retryable: true },
			});
		}
		const session = await issueEmbeddedSession(context, tedi, {
			allowedOrigin: installation.allowedOrigin,
			conversationId: input.conversationId,
			hostOrganizationId: installation.externalTenantId,
			hostOrganizationLabel: input.hostOrganizationLabel,
			hostRole: input.hostRole,
			hostTenantArgument: installation.hostTenantArgument,
			hostTenantNamespace: installation.hostTenantNamespace,
			hostUserId: input.hostUserId,
			hostUserLabel: input.hostUserLabel,
			providerAppId: installation.providerAppId,
			providerAppName: providerApp?.name.trim().slice(0, 200) || undefined,
			providerInstallationId: installation.id,
			webMcpProfile:
				selectedPortableRoute?.profile ?? portableAdmission.profile,
			portableRoute: selectedPortableRoute?.signedRoute,
			hostDelegation: input.hostDelegation,
			turnQuota: readEmbeddedTurnQuota(installation.provenance),
		});
		try {
			await trackWidgetEvent(context.db, {
				id: crypto.randomUUID(),
				organizationId: installation.customerOrganizationId,
				appId: installation.providerAppId,
				sessionId: session.sessionKey,
				eventType: "embedded_session_started",
				displayMode: "inline",
				metadata: {
					installationId: installation.id,
					tediId: tedi.id,
					hostOrganizationId: installation.externalTenantId,
					hostOrganizationLabel: input.hostOrganizationLabel ?? null,
					hostUserId: input.hostUserId,
					hostUserLabel: input.hostUserLabel ?? null,
					hostRole: input.hostRole ?? null,
					origin: installation.allowedOrigin,
				},
			});
		} catch (error) {
			console.error("Embedded session activity tracking failed", {
				installationId: installation.id,
				exception: safeExceptionTopology(error),
			});
		}
		return {
			installationId: installation.id,
			tediSelection,
			analyticsEnabled:
				providerOrganization?.metadata?.tediWidget?.analyticsEnabled === true,
			workspaceId: installation.primaryWorkspaceId,
			...session,
		};
	});
