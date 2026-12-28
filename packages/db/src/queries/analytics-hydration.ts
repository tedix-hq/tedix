import { isAnyMemberSubject, memberSubject } from "./member-subject";
import { and, eq, or } from "drizzle-orm";
import type { DbClient } from "../client";
import { apps, organizationMembers } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { users } from "../schema-pg/tables/organizations";
import { tedis } from "../schema-pg/tables/tedis";
import { anyIds } from "../core-store/pg-sql";

export interface AnalyticsAppRow {
	id: string;
	name: string;
	slug: string;
}

export interface AnalyticsNamespaceAppRow extends AnalyticsAppRow {
	sourceAppId: string | null;
}

export interface AnalyticsToolRow {
	appId: string;
	toolId: string;
	title: string | null;
}

export interface AnalyticsMemberRow {
	descopeUserId: string;
	email: string | null;
	name: string | null;
	avatarUrl: string | null;
	role: string;
}

export interface AnalyticsUserRow {
	id: string;
	email: string | null;
	name: string | null;
	avatarUrl: string | null;
}

export interface AnalyticsTediRow {
	id: string;
	descopeUserId: string | null;
	name: string;
	displayName: string | null;
	slug: string;
	avatar: string | null;
}

export async function listAnalyticsAppsByIds(
	db: DbClient,
	ids: string[],
): Promise<AnalyticsAppRow[]> {
	if (!ids.length) return [];
	return db
		.select({ id: apps.id, name: apps.name, slug: apps.slug })
		.from(apps)
		.where(anyIds(apps.id, ids));
}

export async function listAnalyticsAppsBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<AnalyticsNamespaceAppRow[]> {
	if (!slugs.length) return [];
	return db
		.select({
			id: apps.id,
			name: apps.name,
			slug: apps.slug,
			sourceAppId: apps.sourceAppId,
		})
		.from(apps)
		.where(anyIds(apps.slug, slugs));
}

export async function listAnalyticsTools(
	db: DbClient,
	input: { appIds: string[]; toolIds: string[] },
): Promise<AnalyticsToolRow[]> {
	if (!input.appIds.length || !input.toolIds.length) return [];
	return db
		.select({
			appId: appTools.appId,
			toolId: appTools.toolId,
			title: appTools.title,
		})
		.from(appTools)
		.where(
			and(
				anyIds(appTools.appId, input.appIds),
				anyIds(appTools.toolId, input.toolIds),
			),
		);
}

export async function listAnalyticsOrganizationMembers(
	db: DbClient,
	input: { userIds: string[]; organizationId?: string },
): Promise<AnalyticsMemberRow[]> {
	if (!input.userIds.length) return [];
	return db
		.select({
			descopeUserId: memberSubject<string>(organizationMembers.userId).as(
				"member_subject",
			),
			email: organizationMembers.email,
			name: organizationMembers.name,
			avatarUrl: organizationMembers.avatarUrl,
			role: organizationMembers.role,
		})
		.from(organizationMembers)
		.where(
			and(
				isAnyMemberSubject(organizationMembers.userId, input.userIds),
				input.organizationId
					? eq(organizationMembers.organizationId, input.organizationId)
					: undefined,
			),
		);
}

export async function listAnalyticsUsers(
	db: DbClient,
	ids: string[],
): Promise<AnalyticsUserRow[]> {
	if (!ids.length) return [];
	return db
		.select({
			id: users.id,
			email: users.email,
			name: users.name,
			avatarUrl: users.avatarUrl,
		})
		.from(users)
		.where(anyIds(users.id, ids));
}

function analyticsTediProjection(table: typeof tedis) {
	return {
		id: table.id,
		descopeUserId: table.descopeUserId,
		name: table.name,
		displayName: table.displayName,
		slug: table.slug,
		avatar: table.avatar,
	};
}

export async function listAnalyticsTedis(
	db: DbClient,
	input: {
		principalIds: string[];
		tediIds: string[];
		slugs: string[];
		organizationId?: string;
	},
): Promise<AnalyticsTediRow[]> {
	if (
		!input.principalIds.length &&
		!input.tediIds.length &&
		!input.slugs.length
	)
		return [];
	return db
		.select(analyticsTediProjection(tedis))
		.from(tedis)
		.where(
			and(
				or(
					anyIds(tedis.descopeUserId, input.principalIds),
					anyIds(tedis.id, input.tediIds),
					anyIds(tedis.slug, input.slugs),
				),
				input.organizationId
					? eq(tedis.organizationId, input.organizationId)
					: undefined,
			),
		);
}
