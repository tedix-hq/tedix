import {
	and,
	asc,
	eq,
	exists,
	gt,
	inArray,
	isNotNull,
	isNull,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { jsonParameter, jsonRead } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import { skillSchedules } from "../schema-pg/tables/skills";
import { tedis } from "../schema-pg/tables/tedis";
import { workItems } from "../schema-pg/tables/work";
import { workInteractions } from "../schema-pg/tables/work-interactions";
import {
	osShareLinks,
	osShareSessions,
	osWorkspaceShareLinks,
} from "../schema-pg/tables/workspaces";
import { isMember } from "./member-subject";
import { DEPARTED_TEDI_SCHEDULE_REASON } from "./skill-schedules/lifecycle";

const NOTICE_SCHEMA = "tedix.member-departure.v1";

/** These statements run after the membership update, under the same organization lock. */
export function buildMemberDepartureEffects(
	db: DbQueryClient,
	input: {
		organizationId: string;
		memberId: string;
		userId: string;
		now: string;
	},
) {
	const { organizationId, memberId, userId, now } = input;
	const departingPerson = db
		.select({
			name: sql<string>`coalesce(nullif(trim(${organizationMembers.name}), ''), ${organizationMembers.email})`,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.id, memberId),
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.userId, userId),
				eq(organizationMembers.kind, "human"),
				eq(organizationMembers.status, "left"),
				eq(organizationMembers.updatedAt, now),
			),
		);
	const departed = exists(departingPerson);
	const publicLinks = and(
		eq(osShareLinks.organizationId, organizationId),
		eq(osShareLinks.createdByKind, "user"),
		isMember(sql`${userId}`, osShareLinks.createdById),
		isNull(osShareLinks.revokedAt),
		isNull(osShareLinks.disabledAt),
		or(isNull(osShareLinks.expiresAt), gt(osShareLinks.expiresAt, now)),
	);
	const workspaceLinks = and(
		eq(osWorkspaceShareLinks.organizationId, organizationId),
		isMember(sql`${userId}`, osWorkspaceShareLinks.creatorUserId),
		isNull(osWorkspaceShareLinks.revokedAt),
	);
	const schedules = and(
		eq(skillSchedules.organizationId, organizationId),
		eq(skillSchedules.enabled, true),
		exists(
			db
				.select({ id: tedis.id })
				.from(tedis)
				.where(
					and(
						eq(tedis.organizationId, organizationId),
						eq(tedis.id, skillSchedules.tediId),
						isMember(sql`${userId}`, tedis.ownerUserId),
					),
				),
		),
	);
	const openTasks = db
		.select({
			id: workItems.id,
			number:
				sql<number>`row_number() over (order by ${workItems.createdAt}, ${workItems.id})`.as(
					"task_number",
				),
			total: sql<number>`count(*) over ()`.as("task_total"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, organizationId),
				inArray(workItems.disposition, ["proposed", "accepted"]),
				or(
					and(
						eq(workItems.accountableOwnerType, "user"),
						isMember(sql`${userId}`, workItems.accountableOwnerId),
					),
					and(
						eq(workItems.stewardType, "user"),
						isMember(sql`${userId}`, workItems.stewardId),
					),
				),
			),
		)
		.orderBy(asc(workItems.createdAt), asc(workItems.id))
		.limit(100)
		.as("open_tasks");
	const hasLinks = or(
		exists(
			db.select({ id: osShareLinks.id }).from(osShareLinks).where(publicLinks),
		),
		exists(
			db
				.select({ id: osWorkspaceShareLinks.id })
				.from(osWorkspaceShareLinks)
				.where(workspaceLinks),
		),
	);
	const hasSchedules = exists(
		db.select({ id: skillSchedules.id }).from(skillSchedules).where(schedules),
	);
	const taskLinks = db
		.select({
			links: sql<string>`case when count(*) > 0 then concat(
			${"\n\nSome open tasks are still assigned to this person. Review the assignments in each task:\n\n"}::text,
			string_agg(concat('- [Open task ', ${openTasks.number}, '](/work/items/', ${openTasks.id}, ')'), E'\\n' order by ${openTasks.number}),
			case when max(${openTasks.total}) > count(*) then
				${"\n\nCheck [Planned Work](/work?tab=planned) for the remaining tasks."}::text
			end
		) end`.as("links"),
		})
		.from(openTasks);
	const prompt = sql<string>`concat(
		'This person is no longer a member. Their work and files are still saved.',
		case when ${hasLinks} then ${"\n\nShare links they made were stopped. Open the original file, app or workspace from [Workspaces](/workspaces) and create a replacement link if it should still be shared."}::text end,
		case when ${hasSchedules} then ${"\n\nTheir tedi schedules were paused. Give the tedi to an active member or invite its owner back. Then open [Skills](/skills) and turn back on the schedules you want to keep."}::text end,
		(${taskLinks})
	)`;
	const existing = db
		.select({ id: workInteractions.id })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, organizationId),
				eq(workInteractions.createdAt, now),
				sql`${jsonRead(workInteractions.metadata, ["schema"])} = ${NOTICE_SCHEMA}`,
				sql`${jsonRead(workInteractions.metadata, ["departedMemberId"])} = ${memberId}`,
			),
		);
	const notice = db
		.insert(workInteractions)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}::text`.as("id"),
					orgId: sql<string>`${organizationId}::text`.as("org_id"),
					kind: sql<"coordination">`'coordination'::text`.as("kind"),
					subject:
						sql<string>`'Review what ' || left((${departingPerson}), 100) || ' left behind'`.as(
							"subject",
						),
					prompt: prompt.as("prompt"),
					creatorType: sql<"system">`'system'::text`.as("creator_type"),
					creatorId: sql<string>`'tedix'::text`.as("creator_id"),
					targetType: sql<"user">`'user'::text`.as("target_type"),
					targetId: sql<string>`${organizationMembers.userId}`.as("target_id"),
					createdAt: sql<string>`${now}::text`.as("created_at"),
					metadata: jsonParameter({
						schema: NOTICE_SCHEMA,
						departedMemberId: memberId,
						triage: { status: "ok", urgency: "now" },
					}).as("metadata"),
				})
				.from(organizationMembers)
				.where(
					and(
						departed,
						eq(organizationMembers.organizationId, organizationId),
						eq(organizationMembers.kind, "human"),
						eq(organizationMembers.status, "active"),
						inArray(organizationMembers.role, ["owner", "admin"]),
						isNotNull(organizationMembers.userId),
						or(hasLinks, hasSchedules, sql`(${taskLinks}) is not null`),
						notExists(existing),
					),
				)
				.orderBy(
					sql`case when ${organizationMembers.role} = 'owner' then 0 else 1 end`,
					asc(organizationMembers.id),
				)
				.limit(1),
		)
		.returning({ id: workInteractions.id });
	return [
		notice,
		db
			.update(osShareSessions)
			.set({ revokedAt: now })
			.where(
				and(
					departed,
					isNull(osShareSessions.revokedAt),
					exists(
						db
							.select({ id: osShareLinks.id })
							.from(osShareLinks)
							.where(
								and(
									eq(osShareLinks.id, osShareSessions.shareLinkId),
									publicLinks,
								),
							),
					),
				),
			),
		db
			.update(osShareLinks)
			.set({ disabledAt: now })
			.where(and(departed, publicLinks)),
		// Keep both the old address and its permission graph for the audit history.
		db
			.update(osWorkspaceShareLinks)
			.set({ revokedAt: now })
			.where(and(departed, workspaceLinks)),
		db
			.update(skillSchedules)
			.set({
				enabled: false,
				lastError: DEPARTED_TEDI_SCHEDULE_REASON,
				updatedAt: now,
			})
			.where(and(departed, schedules)),
	] as const;
}
