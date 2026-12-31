import { isMemberSubject } from "./member-subject";
import { and, count, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import { apiKeys } from "../schema-pg/tables/connections";
import { externalAgentPrincipals } from "../schema-pg/tables/external-agents";
import { tedis } from "../schema-pg/tables/tedis";
import {
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
	osWorkspaceCollaborators,
} from "../schema-pg/tables/workspaces";
import type {
	NewOsShareLinkInviteeRow,
	OsShareLinkInviteeRow,
	OsShareLinkRow,
	OsShareSessionRow,
	osShareEmailCodes as d1OsShareEmailCodes,
} from "../schema/os-shares";
import {
	consumeOsShareEmailCode as consumeEmailCode,
	reserveOsShareEmailCode as reserveEmailCode,
} from "./os-share-email-codes";
import { shareCreatorIsActive, type OsShareLinkScopeParams } from "./os-shares";

/** Resolve a live session and advance its last-seen timestamp. */
export async function touchOsShareSession(
	db: DbQueryClient,
	sessionTokenHash: string,
	now: string,
): Promise<OsShareSessionRow | undefined> {
	const [row] = await db
		.update(osShareSessions)
		.set({ lastSeenAt: now })
		.where(
			and(
				eq(osShareSessions.sessionTokenHash, sessionTokenHash),
				isNull(osShareSessions.revokedAt),
				gt(osShareSessions.expiresAt, now),
			),
		)
		.returning();
	return row;
}

/**
 * A live session by id, for a runtime that already holds a signed reference
 * to it (a guest's app session). Read-only: it does not advance last-seen.
 */
export async function getLiveOsShareSession(
	db: DbQueryClient,
	sessionId: string,
	now: string,
): Promise<OsShareSessionRow | undefined> {
	const [row] = await db
		.select()
		.from(osShareSessions)
		.where(
			and(
				eq(osShareSessions.id, sessionId),
				isNull(osShareSessions.revokedAt),
				gt(osShareSessions.expiresAt, now),
			),
		)
		.limit(1);
	return row;
}

/** Everyone on a link's invite list, oldest first. */
export async function listOsShareLinkInvitees(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
): Promise<OsShareLinkInviteeRow[]> {
	return db
		.select()
		.from(osShareLinkInvitees)
		.where(
			and(
				eq(osShareLinkInvitees.organizationId, params.organizationId),
				eq(osShareLinkInvitees.shareLinkId, params.shareLinkId),
			),
		)
		.orderBy(osShareLinkInvitees.addedAt, osShareLinkInvitees.id);
}

/**
 * Add a person to a link's invite list. A repeat for the same email keeps the
 * existing row (and its earlier `added_at`); the insert and the read-back run
 * in one batch.
 */
export async function addOsShareLinkInvitee(
	db: DbQueryClient,
	invitee: NewOsShareLinkInviteeRow & { email: string },
): Promise<OsShareLinkInviteeRow> {
	const [, rows] = await db.batch([
		db.insert(osShareLinkInvitees).values(invitee).onConflictDoNothing(),
		db
			.select()
			.from(osShareLinkInvitees)
			.where(
				and(
					eq(osShareLinkInvitees.shareLinkId, invitee.shareLinkId),
					eq(osShareLinkInvitees.email, invitee.email),
				),
			)
			.limit(1),
	]);
	const row = rows[0];
	if (!row) throw new Error("OS share link invitee insert returned no row");
	return row;
}

export async function setOsShareLinkInviteeRole(
	db: DbQueryClient,
	params: OsShareLinkScopeParams & {
		inviteeId: string;
		role: OsShareLinkInviteeRow["role"];
	},
): Promise<void> {
	await db
		.update(osShareLinkInvitees)
		.set({ role: params.role })
		.where(
			and(
				eq(osShareLinkInvitees.organizationId, params.organizationId),
				eq(osShareLinkInvitees.shareLinkId, params.shareLinkId),
				eq(osShareLinkInvitees.id, params.inviteeId),
			),
		);
}

/**
 * The invited-only links that name a person as someone who may comment on or
 * edit one file, the one that allows more first. Whether a link still opens
 * is for the caller to check.
 */
export function listOsShareFileRoles(
	db: DbQueryClient,
	params: {
		organizationId: string;
		outputId: string;
		userId: string;
		email: string;
	},
) {
	return db
		.select({
			link: osShareLinks,
			inviteeRole: sql<"comment" | "edit">`${osShareLinkInvitees.role}`.as(
				"invitee_role",
			),
		})
		.from(osShareLinkInvitees)
		.innerJoin(
			osShareLinks,
			eq(osShareLinks.id, osShareLinkInvitees.shareLinkId),
		)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, "output"),
				eq(osShareLinks.resourceId, params.outputId),
				eq(osShareLinks.access, "invited"),
				isNull(osShareLinks.revokedAt),
				shareCreatorIsActive(),
				isNotNull(osShareLinkInvitees.role),
				sql`(${osShareLinkInvitees.userId} = ${params.userId} or ${osShareLinkInvitees.email} = ${params.email.trim().toLowerCase()})`,
			),
		)
		.orderBy(desc(osShareLinkInvitees.role));
}

export async function removeOsShareLinkInvitee(
	db: DbQueryClient,
	params: OsShareLinkScopeParams & { inviteeId: string },
): Promise<boolean> {
	const result = await db
		.delete(osShareLinkInvitees)
		.where(
			and(
				eq(osShareLinkInvitees.organizationId, params.organizationId),
				eq(osShareLinkInvitees.shareLinkId, params.shareLinkId),
				eq(osShareLinkInvitees.id, params.inviteeId),
			),
		)
		.returning({ id: osShareLinkInvitees.id });
	return result.length > 0;
}

/**
 * Whether a signed-in person is on a link's invite list, by Tedix user id or
 * by (lowercased) email. A workspace link also admits the workspace's
 * collaborators, who were invited through the workspace itself.
 */
export async function isOsShareLinkInvitee(
	db: DbQueryClient,
	params: {
		link: Pick<OsShareLinkRow, "id" | "resourceType" | "resourceId">;
		userId: string;
		email: string | null;
	},
): Promise<boolean> {
	const email = params.email?.trim().toLowerCase() || null;
	const invitee = db
		.select({ inviteeId: osShareLinkInvitees.id })
		.from(osShareLinkInvitees)
		.where(
			and(
				eq(osShareLinkInvitees.shareLinkId, params.link.id),
				email
					? sql`(${osShareLinkInvitees.userId} = ${params.userId} or ${osShareLinkInvitees.email} = ${email})`
					: eq(osShareLinkInvitees.userId, params.userId),
			),
		)
		.limit(1);
	if (params.link.resourceType !== "workspace") {
		return (await invitee).length > 0;
	}
	const collaborator = db
		.select({ collaboratorId: osWorkspaceCollaborators.id })
		.from(osWorkspaceCollaborators)
		.where(
			and(
				eq(osWorkspaceCollaborators.workspaceId, params.link.resourceId),
				eq(osWorkspaceCollaborators.userId, params.userId),
			),
		)
		.limit(1);
	const [invitees, collaborators] = await db.batch([invitee, collaborator]);
	return invitees.length > 0 || collaborators.length > 0;
}

/**
 * The display name of whoever made a link, for the shared page's
 * "Shared by <name>" line: a person's membership name, a tedi's display name,
 * an external agent's principal name or an API key's name — org-scoped, and
 * null when the principal can no longer be named.
 * personOnly limits attribution to a human membership's nonblank name.
 */
export async function getOsShareCreatorName(
	db: DbQueryClient,
	link: Pick<
		OsShareLinkRow,
		"organizationId" | "createdByKind" | "createdById"
	>,
	options: { personOnly?: boolean } = {},
): Promise<string | null> {
	if (options.personOnly && link.createdByKind !== "user") return null;
	const scope = { organizationId: link.organizationId, id: link.createdById };
	if (link.createdByKind === "user") {
		const [row] = await db
			.select({
				name: organizationMembers.name,
				email: organizationMembers.email,
				kind: organizationMembers.kind,
			})
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, scope.organizationId),
					isMemberSubject(organizationMembers.userId, scope.id),
				),
			)
			.limit(1);
		if (options.personOnly)
			return row?.kind === "human" ? row.name?.trim() || null : null;
		return row?.name ?? row?.email ?? null;
	}
	if (link.createdByKind === "tedi") {
		const [row] = await db
			.select({ displayName: tedis.displayName, name: tedis.name })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, scope.organizationId),
					eq(tedis.id, scope.id),
				),
			)
			.limit(1);
		return row?.displayName ?? row?.name ?? null;
	}
	if (link.createdByKind === "external_agent") {
		const [row] = await db
			.select({ displayName: externalAgentPrincipals.displayName })
			.from(externalAgentPrincipals)
			.where(
				and(
					eq(externalAgentPrincipals.organizationId, scope.organizationId),
					eq(externalAgentPrincipals.id, scope.id),
				),
			)
			.limit(1);
		return row?.displayName ?? null;
	}
	const [row] = await db
		.select({ name: apiKeys.name })
		.from(apiKeys)
		.where(
			and(
				eq(apiKeys.organizationId, scope.organizationId),
				eq(apiKeys.id, scope.id),
			),
		)
		.limit(1);
	return row?.name ?? null;
}

/**
 * Count live sessions for revocation-impact preview. A session outlives the
 * page it was opened in by hours; `seenSince` counts only those an open page
 * has used since then.
 */
export async function countActiveOsShareSessions(
	db: DbQueryClient,
	shareLinkId: string,
	now: string,
	seenSince?: string,
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(osShareSessions)
		.where(
			and(
				eq(osShareSessions.shareLinkId, shareLinkId),
				isNull(osShareSessions.revokedAt),
				gt(osShareSessions.expiresAt, now),
				seenSince ? gt(osShareSessions.lastSeenAt, seenSince) : undefined,
			),
		);
	return row?.value ?? 0;
}

/** Atomic rolling-window reservation: concurrent sends cannot exceed either limit. */
export function reserveOsShareEmailCode(
	db: DbQueryClient,
	params: typeof d1OsShareEmailCodes.$inferInsert & { windowStart: string },
): Promise<boolean> {
	return reserveEmailCode(db, params);
}

/** Increment every guess and consume only a matching, unexpired challenge, once. */
export function consumeOsShareEmailCode(
	db: DbQueryClient,
	params: { linkId: string; email: string; codeHash: string; now: string },
): Promise<boolean> {
	return consumeEmailCode(db, params);
}

/**
 * The email of an active member of the organization, found by their user id
 * or by that email, or null. An organization link keeps it on the session it
 * opens, so later app calls can check that the person is still a member.
 */
export async function getOsShareMemberEmail(
	db: DbQueryClient,
	organizationId: string,
	member: { userId: string } | { email: string },
): Promise<string | null> {
	const [row] = await db
		.select({ email: organizationMembers.email })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				"userId" in member
					? isMemberSubject(organizationMembers.userId, member.userId)
					: eq(organizationMembers.email, member.email),
			),
		)
		.limit(1);
	return row?.email ?? null;
}

/** Email-only admission for guests; no user or workspace-collaborator fallback. */
export async function isOsShareEmailInvited(
	db: DbQueryClient,
	linkId: string,
	email: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: osShareLinkInvitees.id })
		.from(osShareLinkInvitees)
		.where(
			and(
				eq(osShareLinkInvitees.shareLinkId, linkId),
				eq(osShareLinkInvitees.email, email),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** Owner-visible open history, scoped through the link's organization. */
export async function listOsShareEmailOpens(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
) {
	return db
		.select({
			email: osShareSessions.verifiedEmail,
			openedAt: osShareSessions.createdAt,
		})
		.from(osShareSessions)
		.innerJoin(osShareLinks, eq(osShareLinks.id, osShareSessions.shareLinkId))
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.id, params.shareLinkId),
				sql`${osShareSessions.verifiedEmail} is not null`,
				eq(osShareSessions.preview, false),
			),
		)
		.orderBy(desc(osShareSessions.createdAt))
		.limit(100);
}

/**
 * How often a link was opened and when last. `colleagues` names the opens
 * whose proved email belongs to a person in the organization, newest first;
 * every other open is only counted. A manager's previews are not opens.
 */
export async function summarizeOsShareOpens(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
) {
	const byEmail = await db
		.select({
			email: osShareSessions.verifiedEmail,
			opens: count().as("opens"),
			lastOpenedAt: sql<string>`max(${osShareSessions.createdAt})`.as(
				"last_opened_at",
			),
		})
		.from(osShareSessions)
		.innerJoin(osShareLinks, eq(osShareLinks.id, osShareSessions.shareLinkId))
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.id, params.shareLinkId),
				eq(osShareSessions.preview, false),
			),
		)
		.groupBy(osShareSessions.verifiedEmail)
		.orderBy(sql`max(${osShareSessions.createdAt}) desc`);
	// An organization link stores the member's own address on the session, so
	// an exact match finds the member by index.
	const emails = byEmail.flatMap((row) => (row.email ? [row.email] : []));
	const members = emails.length
		? await db
				.select({
					email: organizationMembers.email,
					name: organizationMembers.name,
				})
				.from(organizationMembers)
				.where(
					and(
						eq(organizationMembers.organizationId, params.organizationId),
						eq(organizationMembers.kind, "human"),
						anyIds(organizationMembers.email, emails),
					),
				)
		: [];
	const names = new Map(
		members.map((row) => [row.email, row.name?.trim() || null]),
	);
	return {
		count: byEmail.reduce((total, row) => total + Number(row.opens), 0),
		lastOpenedAt: byEmail[0]?.lastOpenedAt ?? null,
		colleagues: byEmail.flatMap((row) => {
			const { email } = row;
			return email && names.has(email)
				? [
						{
							email,
							name: names.get(email) ?? null,
							count: Number(row.opens),
							lastOpenedAt: row.lastOpenedAt,
						},
					]
				: [];
		}),
	};
}

/**
 * Who saved through a share link, by share session: the email each session
 * proved and, when that person is also a member of the organization, their
 * name. Scoped through the link's organization; a session whose link was
 * deleted is gone and is not returned.
 */
export async function listOsShareSessionPeople(
	db: DbQueryClient,
	params: { organizationId: string; sessionIds: readonly string[] },
): Promise<Map<string, { email: string; name: string | null }>> {
	const people = new Map<string, { email: string; name: string | null }>();
	if (params.sessionIds.length) {
		const rows = await db
			.select({
				sessionId: osShareSessions.id,
				sessionEmail: osShareSessions.verifiedEmail,
				memberName: organizationMembers.name,
			})
			.from(osShareSessions)
			.innerJoin(osShareLinks, eq(osShareLinks.id, osShareSessions.shareLinkId))
			.leftJoin(
				organizationMembers,
				and(
					eq(organizationMembers.organizationId, osShareLinks.organizationId),
					eq(organizationMembers.kind, "human"),
					sql`lower(${organizationMembers.email}) = lower(${osShareSessions.verifiedEmail})`,
				),
			)
			.where(
				and(
					eq(osShareLinks.organizationId, params.organizationId),
					anyIds(osShareSessions.id, [...new Set(params.sessionIds)]),
				),
			);
		for (const row of rows) {
			if (!row.sessionEmail) continue;
			const name = row.memberName?.trim() || null;
			const known = people.get(row.sessionId);
			if (!known || (!known.name && name))
				people.set(row.sessionId, { email: row.sessionEmail, name });
		}
	}
	return people;
}
