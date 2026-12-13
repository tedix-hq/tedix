import {
	WebsiteAuthorizationSchema,
	WebsiteWorkReadToolSchema,
	type ResolveWorkItemAuthorizationInput,
	type WebsiteAuthorization,
} from "@tedix/api-contract/schemas/mcp-governance";
import { normalizeScopeSegment } from "@tedix/db/queries/mcp-grants";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { jsonRead, coreStore, anyIds } from "../core-store/dialect";
import { noteWorkItemChange } from "../core-store/work-change";
import { apps as d1Apps } from "../schema/apps";
import { organizations as d1Organizations } from "../schema/organizations";
import { projects as d1Projects } from "../schema/projects";
import { tedis as d1Tedis } from "../schema/tedis";
import { appTools as d1AppTools } from "../schema/tools";
import {
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workItems as d1WorkItems,
} from "../schema/work-items";

export const OWNED_CHANNEL_AUTHORIZATION_EVENT =
	"owned_channel_authorization" as const;
export const OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT =
	"owned_channel_authorization_revoked" as const;
export const OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY =
	"ownedChannelAuthorizationProof" as const;
/**
 * Is this (appSlug, toolId) pair a publish route the organization declared?
 * Routes live in tenant D1 config: the `ownedChannelPublish.routes` of the
 * organization's own app tool rows, the same declaration the MCP edge uses to
 * gate every call on the boundary. The resolver authorizes only exact routes;
 * a connection-label match gates a call at the edge but never approves one.
 */
export async function isOwnedChannelPublishRoute(
	db: DbClient,
	organizationId: string,
	appSlug: string,
	toolId: string,
): Promise<boolean> {
	const apps = coreTable(db, d1Apps);
	const appTools = coreTable(db, d1AppTools);
	const rows = await db
		.select({
			routes: sql<
				string | null
			>`${jsonRead(db, appTools.config, ["ownedChannelPublish", "routes"])} `.as(
				"owned_channel_publish_routes",
			),
		})
		.from(appTools)
		.innerJoin(
			apps,
			and(eq(apps.id, appTools.appId), eq(apps.organizationId, organizationId)),
		)
		.where(
			sql`${coreStore(db) === "postgres" ? sql`jsonb_typeof(${jsonRead(db, appTools.config, ["ownedChannelPublish", "routes"], "json")})` : sql`json_type(${appTools.config}, '$.ownedChannelPublish.routes')`} = 'array'`,
		)
		.limit(50);
	const route = `${normalizeScopeSegment(appSlug)}:${normalizeScopeSegment(toolId)}`;
	return rows.some((row) => {
		const routes = typeof row.routes === "string" ? safeJson(row.routes) : null;
		return (
			Array.isArray(routes) &&
			routes.some((declared) => {
				if (typeof declared !== "string") return false;
				const separator = declared.indexOf(":");
				if (separator <= 0) return false;
				return (
					`${normalizeScopeSegment(declared.slice(0, separator))}:${normalizeScopeSegment(declared.slice(separator + 1))}` ===
					route
				);
			})
		);
	});
}

function safeJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}
export const OWNED_CHANNEL_MAX_AUTHORIZATION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A non-human authorizer gets a shorter ceiling than a human one. The bound an
 * agent can grant itself should expire well inside the window a human would
 * notice, so an unattended loop that goes wrong stops on its own rather than
 * running for a month.
 */
export const OWNED_CHANNEL_AGENT_MAX_AUTHORIZATION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Principal types that may author an owned-channel authorization receipt.
 * `user` is the human owner/admin path. `external_agent` and `tedi` are the
 * accountable non-human authorizers — each carries a verified identity and an
 * attempt on the item it authorizes. Service principals are deliberately
 * absent: they carry no accountable identity to attribute a publish to.
 *
 * Separation of duties is enforced separately, at the point of use: a `tedi`
 * receipt authored by the tedi that is publishing does not count.
 */
export const OWNED_CHANNEL_AUTHORIZATION_AUTHOR_TYPES = [
	"user",
	"external_agent",
	"tedi",
] as const;

export interface OwnedChannelAuthorizationProofInput {
	commentId: string;
	workItemId: string;
	organizationId: string;
	authorId: string;
	eventType:
		| typeof OWNED_CHANNEL_AUTHORIZATION_EVENT
		| "work.accepted"
		| typeof OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT;
	body: string;
	createdAt: string;
}

function authorizationProofPayload(
	input: OwnedChannelAuthorizationProofInput,
): string {
	return JSON.stringify([
		"tedix-owned-channel-authorization-v1",
		input.commentId,
		input.workItemId,
		input.organizationId,
		input.authorId,
		input.eventType,
		input.body,
		input.createdAt,
	]);
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

function base64UrlToBytes(value: string): Uint8Array | null {
	try {
		const padded = value
			.replaceAll("-", "+")
			.replaceAll("_", "/")
			.padEnd(Math.ceil(value.length / 4) * 4, "=");
		const binary = atob(padded);
		return Uint8Array.from(binary, (character) => character.charCodeAt(0));
	} catch {
		return null;
	}
}

export function recordFromDbJson(
	value: unknown,
): Record<string, unknown> | null {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	if (typeof value !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

async function authorizationProofKey(
	secret: string,
	usage: Array<"sign" | "verify">,
): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		usage,
	);
}

export async function signOwnedChannelAuthorizationProof(
	secret: string,
	input: OwnedChannelAuthorizationProofInput,
): Promise<string> {
	if (!secret)
		throw new Error("Owned-channel authorization signing key missing");
	const signature = await crypto.subtle.sign(
		"HMAC",
		await authorizationProofKey(secret, ["sign"]),
		new TextEncoder().encode(authorizationProofPayload(input)),
	);
	return bytesToBase64Url(new Uint8Array(signature));
}

export async function verifyOwnedChannelAuthorizationProof(
	secret: string,
	input: OwnedChannelAuthorizationProofInput,
	metadata: Record<string, unknown> | null,
): Promise<boolean> {
	const proof = metadata?.[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY];
	if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
	const record = proof as Record<string, unknown>;
	if (record.version !== 1 || typeof record.signature !== "string")
		return false;
	const signature = base64UrlToBytes(record.signature);
	if (!signature || !secret) return false;
	const signatureBytes = new Uint8Array(signature.byteLength);
	signatureBytes.set(signature);
	return crypto.subtle.verify(
		"HMAC",
		await authorizationProofKey(secret, ["verify"]),
		signatureBytes.buffer,
		new TextEncoder().encode(authorizationProofPayload(input)),
	);
}

/** An organization's owned-channel settings from `metadata.ownedChannel`. */
export interface OrganizationOwnedChannel {
	channel: string;
	/**
	 * The configured publisher tedi's stable id. Slug-only legacy configs are
	 * resolved to the id of the active tedi holding that slug here, so callers
	 * never match on a slug a retirement can release.
	 */
	publisherTediId: string | null;
	publisherTediSlug: string | null;
	collection: string | null;
	locales: string[];
}

function trimmedText(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * The organization's owned-channel settings, or null when no channel is set.
 * Receipts name the channel and collection and stop counting when either
 * changes or is removed; only the configured publisher tedi may use them.
 */
export async function getOrganizationOwnedChannel(
	db: DbClient,
	organizationId: string,
): Promise<OrganizationOwnedChannel | null> {
	const organizations = coreTable(db, d1Organizations);
	const [row] = await db
		.select({
			config: sql<
				string | null
			>`${jsonRead(db, organizations.metadata, ["ownedChannel"])} `.as(
				"owned_channel",
			),
		})
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	const config =
		typeof row?.config === "string" ? recordFromDbJson(row.config) : null;
	const channel = trimmedText(config?.channel);
	if (!config || !channel) return null;
	const publisherTediSlug = trimmedText(config.publisherTediSlug);
	let publisherTediId = trimmedText(config.publisherTediId);
	if (!publisherTediId && publisherTediSlug) {
		const tedis = coreTable(db, d1Tedis);
		const [publisher] = await db
			.select({ id: tedis.id })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, organizationId),
					eq(tedis.slug, publisherTediSlug),
					eq(tedis.status, "active"),
				),
			)
			.limit(1);
		publisherTediId = publisher?.id ?? null;
	}
	return {
		channel,
		publisherTediId,
		publisherTediSlug,
		collection: trimmedText(config.collection),
		locales: Array.isArray(config.locales)
			? config.locales.flatMap((locale) => trimmedText(locale) ?? [])
			: [],
	};
}

export function matchesWebsiteAction(
	scope: WebsiteAuthorization,
	action: NonNullable<
		ResolveWorkItemAuthorizationInput["websiteCall"]
	>["action"],
	args: Record<string, unknown>,
) {
	if (WebsiteWorkReadToolSchema.safeParse(action).success) return true;
	if (action === "content_publish") {
		return (
			!args.overrideLock &&
			args.publishedAt === undefined &&
			scope.content?.some(
				(item) =>
					item.collection === args.collection &&
					item.id === args.id &&
					item.locale === args.locale &&
					item._rev === args._rev,
			)
		);
	}
	if (
		action === "stage_theme" ||
		(action === "theme_deploy" && args.candidateId === undefined)
	)
		return (
			scope.candidateId === undefined &&
			args.candidateId === undefined &&
			args.sourceCommit === scope.sourceCommit
		);
	// CMS creates the candidate under a job id containing the full source SHA
	// and looks it up under the selected site's bucket prefix at activation.
	return (
		typeof args.candidateId === "string" &&
		WebsiteAuthorizationSchema.shape.candidateId.safeParse(args.candidateId)
			.success &&
		args.sourceCommit === undefined &&
		args.candidateId.endsWith(`-s${scope.sourceCommit}`) &&
		(scope.candidateId === undefined || args.candidateId === scope.candidateId)
	);
}

export async function listActivePublisherAttempts(
	db: DbClient,
	input: { organizationId: string; subjectId: string },
	publisherTediId: string,
	nowIso: string,
) {
	const projects = coreTable(db, d1Projects);
	const tedis = coreTable(db, d1Tedis);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	return db
		.select({
			workItemId: sql<string>`${workItems.id}`.as("authorization_work_item_id"),
			parentWorkItemId: workItems.parentWorkItemId,
			projectId: workItems.projectId,
			workKind: workItems.workKind,
			status: workItems.disposition,
			metadata: workItems.metadata,
			attemptId: sql<string>`${workAttempts.id}`.as("authorization_attempt_id"),
		})
		.from(workItems)
		.innerJoin(projects, eq(workItems.projectId, projects.id))
		.innerJoin(
			tedis,
			and(
				eq(workItems.accountableOwnerId, tedis.id),
				eq(tedis.organizationId, input.organizationId),
				eq(tedis.id, publisherTediId),
				eq(tedis.status, "active"),
			),
		)
		.innerJoin(
			workAttempts,
			and(
				eq(workAttempts.workItemId, workItems.id),
				eq(workAttempts.orgId, input.organizationId),
				eq(workAttempts.executorType, "tedi"),
				eq(workAttempts.executorId, input.subjectId),
				inArray(workAttempts.runtimeState, [
					"queued",
					"running",
					"waiting",
					"retrying",
				]),
				or(isNull(workAttempts.expiresAt), gt(workAttempts.expiresAt, nowIso)),
			),
		)
		.where(
			and(
				eq(workItems.orgId, input.organizationId),
				eq(projects.orgId, input.organizationId),
				eq(projects.status, "active"),
				eq(workItems.accountableOwnerId, input.subjectId),
				eq(workItems.accountableOwnerType, "tedi"),
				eq(workItems.accountableOwnerId, input.subjectId),
				eq(workItems.disposition, "accepted"),
				sql`NOT EXISTS (SELECT 1 FROM work_items child WHERE child.org_id = ${input.organizationId} AND child.parent_work_item_id = ${workItems.id})`,
			),
		)
		.orderBy(desc(workItems.acceptedAt))
		.limit(2);
}

export async function getAuthorizationScopes(
	db: DbClient,
	input: { organizationId: string },
	activeAttempt: Awaited<
		ReturnType<typeof listActivePublisherAttempts>
	>[number],
) {
	const workItems = coreTable(db, d1WorkItems);
	const authorizationScopes = [
		{
			id: activeAttempt.workItemId,
			workKind: activeAttempt.workKind,
			status: activeAttempt.status,
			projectId: activeAttempt.projectId,
			metadata: activeAttempt.metadata,
		},
	];
	const parent0 = alias(workItems, "authorization_parent_0");
	const parent1 = alias(workItems, "authorization_parent_1");
	const parent2 = alias(workItems, "authorization_parent_2");
	const parent3 = alias(workItems, "authorization_parent_3");
	const parent4 = alias(workItems, "authorization_parent_4");
	const parentFields = (
		parent:
			| typeof parent0
			| typeof parent1
			| typeof parent2
			| typeof parent3
			| typeof parent4,
		prefix: string,
	) => ({
		id: sql<string>`${parent.id}`.as(`${prefix}_id`),
		workKind: sql<typeof activeAttempt.workKind>`${parent.workKind}`.as(
			`${prefix}_kind`,
		),
		status: sql<typeof activeAttempt.status>`${parent.disposition}`.as(
			`${prefix}_status`,
		),
		projectId: sql<string | null>`${parent.projectId}`.as(`${prefix}_project`),
		metadata: sql<typeof activeAttempt.metadata>`${parent.metadata}`
			.mapWith(parent.metadata)
			.as(`${prefix}_metadata`),
	});
	const [ancestry] = await db
		.select({
			first: parentFields(parent0, "p0"),
			second: parentFields(parent1, "p1"),
			third: parentFields(parent2, "p2"),
			fourth: parentFields(parent3, "p3"),
			fifth: parentFields(parent4, "p4"),
		})
		.from(parent0)
		.leftJoin(
			parent1,
			and(
				eq(parent1.id, parent0.parentWorkItemId),
				eq(parent1.orgId, input.organizationId),
			),
		)
		.leftJoin(
			parent2,
			and(
				eq(parent2.id, parent1.parentWorkItemId),
				eq(parent2.orgId, input.organizationId),
			),
		)
		.leftJoin(
			parent3,
			and(
				eq(parent3.id, parent2.parentWorkItemId),
				eq(parent3.orgId, input.organizationId),
			),
		)
		.leftJoin(
			parent4,
			and(
				eq(parent4.id, parent3.parentWorkItemId),
				eq(parent4.orgId, input.organizationId),
			),
		)
		.where(
			and(
				eq(parent0.id, activeAttempt.parentWorkItemId ?? ""),
				eq(parent0.orgId, input.organizationId),
			),
		)
		.limit(1);
	const ancestors = ancestry
		? [
				ancestry.first,
				ancestry.second,
				ancestry.third,
				ancestry.fourth,
				ancestry.fifth,
			]
		: [];
	for (const parent of ancestors) {
		if (
			!parent?.id ||
			authorizationScopes.some((scope) => scope.id === parent.id) ||
			parent.projectId !== activeAttempt.projectId
		)
			break;
		authorizationScopes.push(parent);
	}

	return authorizationScopes;
}

export async function listVerifiedAuthorizationComments(
	db: DbClient,
	input: {
		organizationId: string;
		subjectId: string;
		authorizationSigningSecret: string;
	},
	authorizationScopeIds: string[],
) {
	const workEvents = coreTable(db, d1WorkEvents);
	const comments = await db
		.select({
			id: workEvents.id,
			workItemId: workEvents.workItemId,
			authorType: workEvents.actorType,
			authorId: workEvents.actorId,
			body: sql<string>`COALESCE(${jsonRead(db, workEvents.payload, ["body"])} , '')`,
			createdAt: workEvents.occurredAt,
			eventType: workEvents.eventType,
			metadata: workEvents.payload,
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, input.organizationId),
				// bound-params: scope walk above caps the chain at 1 leaf + 5 parents
				anyIds(db, workEvents.workItemId, authorizationScopeIds),
				inArray(workEvents.actorType, OWNED_CHANNEL_AUTHORIZATION_AUTHOR_TYPES),
				isNotNull(workEvents.actorId),
				inArray(workEvents.eventType, [
					OWNED_CHANNEL_AUTHORIZATION_EVENT,
					OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				]),
			),
		)
		.orderBy(desc(workEvents.occurredAt))
		.limit(20);

	const verifiedComments: typeof comments = [];
	for (const comment of comments) {
		if (!comment.authorId?.trim()) continue;
		// Separation of duties: the publishing tedi may not be the principal
		// that authorized the publish. Enforced here rather than at authorize
		// time, because authorize time does not yet know who will publish.
		if (
			comment.authorType === "tedi" &&
			comment.authorId.trim() === input.subjectId
		) {
			continue;
		}
		if (
			!(await verifyOwnedChannelAuthorizationProof(
				input.authorizationSigningSecret,
				{
					commentId: comment.id,
					workItemId: comment.workItemId,
					organizationId: input.organizationId,
					authorId: comment.authorId,
					eventType: comment.eventType as
						| typeof OWNED_CHANNEL_AUTHORIZATION_EVENT
						| typeof OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
					body: comment.body,
					createdAt: comment.createdAt,
				},
				comment.metadata,
			))
		) {
			continue;
		}
		verifiedComments.push(comment);
	}
	return verifiedComments;
}

/** Persist the signed receipt in the same ledger the publish boundary reads. */
export async function recordOwnedChannelAuthorizationEvent(
	db: DbClient,
	input: {
		id: string;
		orgId: string;
		workItemId: string;
		actorId: string;
		eventType:
			| typeof OWNED_CHANNEL_AUTHORIZATION_EVENT
			| typeof OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT;
		body: string;
		signature: string;
		occurredAt: string;
	},
) {
	noteWorkItemChange(input.orgId, input.workItemId);
	const workEvents = coreTable(db, d1WorkEvents);
	const [event] = await db
		.insert(workEvents)
		.values({
			id: input.id,
			orgId: input.orgId,
			workItemId: input.workItemId,
			actorType: "user",
			actorId: input.actorId,
			eventType: input.eventType,
			occurredAt: input.occurredAt,
			payload: {
				body: input.body,
				[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY]: {
					version: 1,
					signature: input.signature,
				},
			},
		})
		.returning();
	if (!event)
		throw new Error("Owned-channel authorization event was not recorded");
	return event;
}
