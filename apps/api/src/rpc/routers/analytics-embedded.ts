import {
	listEmbeddedAttentionReviews,
	listEmbeddedProviderActivity,
	trackEmbeddedAttentionOutcome,
	trackEmbeddedAttentionOutcomes,
} from "@tedix/db/queries/analytics";
import { resolveActiveProviderInstallationForOutcome } from "@tedix/db/queries/provider-installations";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withServiceAuth } from "../orpc-forwarded-identity";
import { analyticsOs, authedAnalyticsOs } from "./analytics/implementer";

export const getEmbeddedProviderActivityProcedure =
	authedAnalyticsOs.getEmbeddedProviderActivity
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const providerOrganizationId = requireOrgId(
				context,
				"embedded provider activity",
			);
			const source = await listEmbeddedProviderActivity(context.db, {
				providerOrganizationId,
				from: input.from,
				to: input.to,
				limit: 1_000,
				installationId: input.installationId,
				hostUserId: input.hostUserId,
			});
			const rows = source.flatMap((row) => {
				const createdAt = row.createdAt
					? normalizeD1Timestamp(row.createdAt)
					: null;
				return createdAt ? [{ ...row, createdAt }] : [];
			});
			const tenants = new Map<
				string,
				{
					installationId: string;
					externalTenantId: string;
					users: Set<string>;
					sessions: Set<string>;
					events: number;
					lastSeenAt: string;
				}
			>();
			const users = new Map<
				string,
				{
					installationId: string;
					externalTenantId: string;
					hostUserId: string;
					hostUserLabel: string | null;
					hostRole: string | null;
					sessions: Set<string>;
					events: number;
					lastSeenAt: string;
				}
			>();
			for (const row of rows) {
				const tenant = tenants.get(row.installationId) ?? {
					installationId: row.installationId,
					externalTenantId: row.externalTenantId,
					users: new Set<string>(),
					sessions: new Set<string>(),
					events: 0,
					lastSeenAt: row.createdAt,
				};
				tenant.users.add(row.hostUserId);
				tenant.sessions.add(row.sessionId);
				tenant.events += 1;
				tenants.set(row.installationId, tenant);

				const key = `${row.installationId}:${row.hostUserId}`;
				const user = users.get(key) ?? {
					installationId: row.installationId,
					externalTenantId: row.externalTenantId,
					hostUserId: row.hostUserId,
					hostUserLabel: row.hostUserLabel,
					hostRole: row.hostRole,
					sessions: new Set<string>(),
					events: 0,
					lastSeenAt: row.createdAt,
				};
				if (!user.hostUserLabel && row.hostUserLabel)
					user.hostUserLabel = row.hostUserLabel;
				if (!user.hostRole && row.hostRole) user.hostRole = row.hostRole;
				user.sessions.add(row.sessionId);
				user.events += 1;
				users.set(key, user);
			}
			return {
				from: input.from,
				to: input.to,
				tenants: [...tenants.values()].map(({ users, sessions, ...row }) => ({
					...row,
					activeUsers: users.size,
					sessions: sessions.size,
				})),
				users: [...users.values()].map(({ sessions, ...row }) => ({
					...row,
					sessions: sessions.size,
				})),
				recent: rows.slice(0, input.limit).map((row) => ({
					id: row.id,
					installationId: row.installationId,
					externalTenantId: row.externalTenantId,
					hostUserId: row.hostUserId,
					hostUserLabel: row.hostUserLabel,
					eventType: row.eventType,
					createdAt: row.createdAt,
				})),
			};
		});

export const trackEmbeddedAttentionOutcomeProcedure =
	analyticsOs.trackEmbeddedAttentionOutcome
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			const organizationId = context.headers.get("X-Tedix-Org-Id");
			const tediId = context.headers.get("X-Tedix-Tedi-Id");
			if (!organizationId || !tediId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Embedded Tedi authority headers are required",
				);
			}
			const installation = await resolveActiveProviderInstallationForOutcome(
				context.db,
				{
					installationId: input.installationId,
					providerAppId: input.providerAppId,
					customerOrganizationId: organizationId,
					primaryTediId: tediId,
					externalTenantId: input.hostOrganizationId,
					allowedOrigin: input.origin,
				},
			);
			if (!installation) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Embedded attention authority does not match an active installation",
				);
			}
			await trackEmbeddedAttentionOutcome(context.db, {
				id: input.id,
				organizationId,
				appId: installation.providerAppId,
				sessionId: input.sessionId,
				eventType: `attention_${input.eventType}`,
				widgetKey: input.attentionRef,
				displayMode: "inline",
				metadata: {
					installationId: installation.id,
					tediId,
					hostOrganizationId: input.hostOrganizationId,
					hostUserId: input.hostUserId,
					origin: input.origin,
				},
			});
			return { success: true as const };
		});

function normalizeD1Timestamp(value: string): string | null {
	const candidate = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
	const parsed = Date.parse(candidate);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export const correlateEmbeddedAttentionFollowUpsProcedure =
	analyticsOs.correlateEmbeddedAttentionFollowUps
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			const organizationId = context.headers.get("X-Tedix-Org-Id");
			const tediId = context.headers.get("X-Tedix-Tedi-Id");
			if (!organizationId || !tediId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Embedded Tedi authority headers are required",
				);
			}
			const installation = await resolveActiveProviderInstallationForOutcome(
				context.db,
				{
					installationId: input.installationId,
					providerAppId: input.providerAppId,
					customerOrganizationId: organizationId,
					primaryTediId: tediId,
					externalTenantId: input.hostOrganizationId,
					allowedOrigin: input.origin,
				},
			);
			if (!installation) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Embedded attention authority does not match an active installation",
				);
			}

			const reviews = await listEmbeddedAttentionReviews(context.db, {
				organizationId,
				appId: installation.providerAppId,
				installationId: installation.id,
				tediId,
				hostOrganizationId: input.hostOrganizationId,
				hostUserId: input.hostUserId,
				origin: input.origin,
				attentionRefs: [...new Set(input.attentionRefs)],
			});
			const items = reviews.flatMap((review) => {
				const reviewedAt = normalizeD1Timestamp(review.reviewedAt);
				return reviewedAt
					? [
							{
								attentionRef: review.attentionRef,
								state: "still_open" as const,
								reviewedAt,
							},
						]
					: [];
			});
			await trackEmbeddedAttentionOutcomes(
				context.db,
				items.map((item) => ({
					id: crypto.randomUUID(),
					organizationId,
					appId: installation.providerAppId,
					sessionId: input.sessionId,
					eventType: "attention_still_open",
					widgetKey: item.attentionRef,
					displayMode: "inline",
					metadata: {
						installationId: installation.id,
						tediId,
						hostOrganizationId: input.hostOrganizationId,
						hostUserId: input.hostUserId,
						origin: input.origin,
						reviewedAt: item.reviewedAt,
						sourceGeneratedAt: input.sourceGeneratedAt,
					},
				})),
			);
			return { items };
		});
