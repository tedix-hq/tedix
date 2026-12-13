import { jsonRead, coreStore, anyIds } from "../core-store/dialect";
import { coreTable } from "../core-store/client";
/**
 * MCP tool-approval grant query helpers.
 *
 * Isolated MCP-gateway grant layer for `apps/mcp/src/mcp/governance.ts`'s
 * `requireDestructiveToolApproval`. See `../schema/mcp-governance.ts` for the
 * scope model and the explicit "do not converge with the kernel write-proposal
 * approval system" note.
 */

import {
	OwnedChannelAuthorizationReceiptSchema,
	WebsiteAuthorizationSchema,
	WebsiteWorkReadToolSchema,
	type WebsiteAuthorization,
	type ResolveWorkItemAuthorizationInput,
} from "@tedix/api-contract/schemas/mcp-governance";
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
import {
	type McpToolApprovalGrant,
	type McpToolApprovalGrantKind,
	mcpToolApprovalGrants as d1McpToolApprovalGrants,
} from "../schema/mcp-governance";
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
import { noteWorkItemChange } from "../core-store/work-change";

export type { McpToolApprovalGrant, McpToolApprovalGrantKind };

/** Trim + lowercase a scope segment. Keeps matching case-insensitive and
 * whitespace-insensitive without ever doing substring/prefix comparison. */
function normalizeScopeSegment(value: string): string {
	return value.trim().toLowerCase();
}

/**
 * Canonical scope-pattern string for a grant row: `{appSlug}:{toolId}`.
 * `toolId` may be the literal `"*"` to mean "every tool in this app", and
 * `appSlug` may be `"*"` (with `toolId` also `"*"`) to mean "every tool in
 * every app". Any other combination of wildcards is rejected — half-open
 * patterns like `"*:list_skills"` (any app, one tool) are deliberately not
 * supported: they would let a grant issued under app A silently satisfy a
 * same-named tool in app B.
 */
export function buildGrantScope(appSlug: string, toolId: string): string {
	const app = normalizeScopeSegment(appSlug);
	const tool = normalizeScopeSegment(toolId);
	if (app === "*" && tool !== "*") {
		throw new Error(
			`Invalid MCP grant scope: "*:${toolId}" is not supported — a global app wildcard must also wildcard the tool ("*:*").`,
		);
	}
	return `${app}:${tool}`;
}

/**
 * The finite, exact-match candidate scopes that could authorize a call to
 * `toolId` in `appSlug`, ordered most-specific first. `findActiveGrant` probes
 * these in order and returns on the first hit — an exact-tool grant always
 * wins over a same-app wildcard, which always wins over the global wildcard.
 *
 * This is EXACT STRING EQUALITY against a small fixed list, never a
 * LIKE/prefix/substring match — a grant for `"appA:tool_x"` can never match a
 * call to `"appA:tool_xy"` or `"appB:tool_x"`.
 */
export function buildGrantScopeCandidates(
	appSlug: string,
	toolId: string,
): string[] {
	return [
		buildGrantScope(appSlug, toolId),
		buildGrantScope(appSlug, "*"),
		buildGrantScope("*", "*"),
	];
}

export interface CreateGrantArgs {
	id?: string;
	organizationId: string;
	subjectId: string;
	/** App slug the scope is issued under. Use `"*"` only with `toolId: "*"`. */
	appSlug: string;
	/** Concrete tool id, or `"*"` for every tool in `appSlug`. */
	toolId: string;
	grantKind: McpToolApprovalGrantKind;
	/** ISO timestamp. Omit/null for a grant that never expires. */
	expiresAt?: string | null;
	reason?: string | null;
}

/**
 * Create a durable grant. This is the ONLY way a grant comes into existence —
 * no code path in this batch issues one automatically. Intended for a future
 * operator-facing RPC/UI (deliberately not built in this batch); today it is
 * callable only from trusted server-side/ops contexts.
 */
export async function createGrant(
	db: DbClient,
	args: CreateGrantArgs,
): Promise<McpToolApprovalGrant> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const id = args.id ?? crypto.randomUUID();
	const scope = buildGrantScope(args.appSlug, args.toolId);
	const [created] = await db
		.insert(mcpToolApprovalGrants)
		.values({
			id,
			organizationId: args.organizationId,
			subjectId: args.subjectId,
			toolId: scope,
			grantKind: args.grantKind,
			expiresAt: args.expiresAt ?? null,
			reason: args.reason ?? null,
		})
		.returning();
	if (!created) {
		throw new Error(`Failed to create MCP tool approval grant: ${id}`);
	}
	return created;
}

export interface FindActiveGrantArgs {
	organizationId: string;
	subjectId: string;
	appSlug: string;
	toolId: string;
	grantKind: McpToolApprovalGrantKind;
	/** ISO timestamp to evaluate expiry against. Defaults to `new Date().toISOString()`. */
	nowIso?: string;
}

/**
 * Find an active grant covering `(appSlug, toolId)` for `subjectId` within
 * `organizationId`, of the exact requested `grantKind`. "Active" means:
 *   - org-scoped to `organizationId` (never crosses orgs)
 *   - subject-scoped to `subjectId` (never crosses identities)
 *   - scope-matched via `buildGrantScopeCandidates` exact equality (never a
 *     prefix/substring match)
 *   - `consumedAt IS NULL` (a consumed "once" grant is never active again)
 *   - `expiresAt IS NULL OR expiresAt > now` (an expired grant is never active)
 *
 * Read-only — does not consume anything. Callers that intend to honor an
 * "once" grant MUST separately call `consumeGrant` and only treat the call as
 * approved if that CAS succeeds.
 */
export async function findActiveGrant(
	db: DbClient,
	args: FindActiveGrantArgs,
): Promise<McpToolApprovalGrant | undefined> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const now = args.nowIso ?? new Date().toISOString();
	const candidates = buildGrantScopeCandidates(args.appSlug, args.toolId);
	const rows = await db
		.select()
		.from(mcpToolApprovalGrants)
		.where(
			and(
				eq(mcpToolApprovalGrants.organizationId, args.organizationId),
				eq(mcpToolApprovalGrants.subjectId, args.subjectId),
				anyIds(db, mcpToolApprovalGrants.toolId, candidates),
				eq(mcpToolApprovalGrants.grantKind, args.grantKind),
				isNull(mcpToolApprovalGrants.consumedAt),
				or(
					isNull(mcpToolApprovalGrants.expiresAt),
					gt(mcpToolApprovalGrants.expiresAt, now),
				),
			),
		)
		.orderBy(
			sql`CASE ${mcpToolApprovalGrants.toolId} WHEN ${candidates[0]} THEN 0 WHEN ${candidates[1]} THEN 1 ELSE 2 END`,
			mcpToolApprovalGrants.createdAt,
		)
		.limit(1);
	return rows[0];
}

export interface ConsumeGrantArgs {
	grantId: string;
	organizationId: string;
	consumedAtIso?: string;
}

export interface ConsumeGrantResult {
	/** True only for the caller whose CAS actually stamped consumedAt. */
	consumed: boolean;
	grant: McpToolApprovalGrant | undefined;
}

/**
 * Consume a "once" grant exactly once, even under a race: the UPDATE is
 * guarded by `consumed_at IS NULL`, so of any number of concurrent callers
 * racing the same grant row, exactly one UPDATE matches a row and returns it —
 * every other caller's UPDATE matches zero rows and gets `consumed: false`.
 * This is a conditional CAS write, not a read-then-write — SQLite/D1 execute
 * the UPDATE atomically so there is no read-modify-write window to lose.
 *
 * A failed consume (`consumed: false`) must NEVER be treated as approval by
 * callers — it means either the grant was already used, or never existed /
 * belongs to a different org.
 */
export async function consumeGrant(
	db: DbClient,
	args: ConsumeGrantArgs,
): Promise<ConsumeGrantResult> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const consumedAt = args.consumedAtIso ?? new Date().toISOString();
	const [updated] = await db
		.update(mcpToolApprovalGrants)
		.set({ consumedAt })
		.where(
			and(
				eq(mcpToolApprovalGrants.id, args.grantId),
				eq(mcpToolApprovalGrants.organizationId, args.organizationId),
				isNull(mcpToolApprovalGrants.consumedAt),
			),
		)
		.returning();
	return { consumed: Boolean(updated), grant: updated };
}

export interface ResolveToolApprovalGrantArgs {
	organizationId: string;
	subjectId: string;
	appSlug: string;
	toolId: string;
	grantKind: McpToolApprovalGrantKind;
	nowIso?: string;
}

export interface ResolveToolApprovalGrantResult {
	approved: boolean;
	grantId: string | null;
}

/**
 * Atomic find-and-(if "once")-consume in one call — the single operation the
 * apps/api service-binding endpoint exposes to apps/mcp so the governance gate
 * resolves in exactly one round trip.
 *
 * - `grantKind: "always"` — an active grant approves every call; never
 *   consumed.
 * - `grantKind: "once"` — an active grant must win its consume CAS to
 *   approve. If the CAS is lost (raced by a concurrent call), this returns
 *   `approved: false` — it does NOT fall back to searching for another
 *   matching grant. The caller (governance.ts) treats `approved: false` as a
 *   terminal denial, including when agent auto-confirm is enabled.
 */
export async function resolveToolApprovalGrant(
	db: DbClient,
	args: ResolveToolApprovalGrantArgs,
): Promise<ResolveToolApprovalGrantResult> {
	const grant = await findActiveGrant(db, args);
	if (!grant) return { approved: false, grantId: null };

	if (grant.grantKind === "always") {
		return { approved: true, grantId: grant.id };
	}

	// "once" — must win the consume CAS to count as approved.
	const { consumed } = await consumeGrant(db, {
		grantId: grant.id,
		organizationId: args.organizationId,
		consumedAtIso: args.nowIso,
	});
	return consumed
		? { approved: true, grantId: grant.id }
		: { approved: false, grantId: null };
}

/**
 * Organization-wide opt-in for one declared tool action type, stored as an
 * `always` grant row. `*` is never a caller actor id and `action_type` is not
 * an app slug (slugs use hyphens), so these rows never satisfy the per-subject
 * tool lookup above, and per-subject rows never satisfy this one.
 */
const ACTION_TYPE_OPT_IN_SUBJECT = "*" as const;
const ACTION_TYPE_SCOPE_PREFIX = "action_type:";

function actionTypeScope(actionType: string): string {
	return `${ACTION_TYPE_SCOPE_PREFIX}${normalizeScopeSegment(actionType)}`;
}

function activeActionTypeOptIns(
	db: DbClient,
	organizationId: string,
	nowIso: string,
) {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	return and(
		eq(mcpToolApprovalGrants.organizationId, organizationId),
		eq(mcpToolApprovalGrants.subjectId, ACTION_TYPE_OPT_IN_SUBJECT),
		eq(mcpToolApprovalGrants.grantKind, "always"),
		isNull(mcpToolApprovalGrants.consumedAt),
		or(
			isNull(mcpToolApprovalGrants.expiresAt),
			gt(mcpToolApprovalGrants.expiresAt, nowIso),
		),
	);
}

export interface ActionTypeOptIn {
	grantId: string;
	actionType: string;
	reason: string | null;
	createdAt: string;
}

/** The action type an org admin opted in, or undefined. Read-only. */
export async function findActionTypeOptIn(
	db: DbClient,
	args: { organizationId: string; actionType: string; nowIso?: string },
): Promise<ActionTypeOptIn | undefined> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const [row] = await db
		.select()
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(
					db,
					args.organizationId,
					args.nowIso ?? new Date().toISOString(),
				),
				eq(mcpToolApprovalGrants.toolId, actionTypeScope(args.actionType)),
			),
		)
		.orderBy(mcpToolApprovalGrants.createdAt)
		.limit(1);
	return row
		? {
				grantId: row.id,
				actionType: row.toolId.slice(ACTION_TYPE_SCOPE_PREFIX.length),
				reason: row.reason,
				createdAt: row.createdAt,
			}
		: undefined;
}

export async function listActionTypeOptIns(
	db: DbClient,
	args: { organizationId: string; nowIso?: string },
): Promise<ActionTypeOptIn[]> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const rows = await db
		.select()
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(
					db,
					args.organizationId,
					args.nowIso ?? new Date().toISOString(),
				),
				sql`${mcpToolApprovalGrants.toolId} LIKE ${`${ACTION_TYPE_SCOPE_PREFIX}%`}`,
			),
		)
		.orderBy(mcpToolApprovalGrants.toolId)
		.limit(200);
	return rows.map((row) => ({
		grantId: row.id,
		actionType: row.toolId.slice(ACTION_TYPE_SCOPE_PREFIX.length),
		reason: row.reason,
		createdAt: row.createdAt,
	}));
}

/**
 * Turn one action type's opt-in on or off. Callers must check the admin and
 * that the type is not platform-critical. Turning off expires the row, so the
 * grant history stays readable. Idempotent in both directions.
 */
export async function setActionTypeOptIn(
	db: DbClient,
	args: {
		organizationId: string;
		actionType: string;
		enabled: boolean;
		/** Recorded on the row and named in run history, e.g. "set by user:abc". */
		reason: string;
		nowIso?: string;
	},
): Promise<ActionTypeOptIn | undefined> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const nowIso = args.nowIso ?? new Date().toISOString();
	const existing = await findActionTypeOptIn(db, { ...args, nowIso });
	if (args.enabled) {
		if (existing) return existing;
		const [created] = await db
			.insert(mcpToolApprovalGrants)
			.values({
				id: crypto.randomUUID(),
				organizationId: args.organizationId,
				subjectId: ACTION_TYPE_OPT_IN_SUBJECT,
				toolId: actionTypeScope(args.actionType),
				grantKind: "always",
				reason: args.reason,
			})
			.returning();
		if (!created) throw new Error("Action type opt-in was not recorded");
		return {
			grantId: created.id,
			actionType: normalizeScopeSegment(args.actionType),
			reason: created.reason,
			createdAt: created.createdAt,
		};
	}
	await db
		.update(mcpToolApprovalGrants)
		.set({ expiresAt: nowIso })
		.where(
			and(
				activeActionTypeOptIns(db, args.organizationId, nowIso),
				eq(mcpToolApprovalGrants.toolId, actionTypeScope(args.actionType)),
			),
		);
	return undefined;
}

/**
 * An organization's changes to the everyday auto-approval default, stored as
 * organization-wide grant rows like action-type opt-ins:
 * `auto_approval:group_off:<group>`, `auto_approval:tool_on:<tool>` and
 * `auto_approval:tool_off:<tool>`. The subject `*` never equals a caller id,
 * so these rows can never satisfy a per-caller tool grant lookup.
 */
const AUTO_APPROVAL_ENTRY_KINDS = [
	"group_off",
	"tool_on",
	"tool_off",
	"agent_delegation_on",
] as const;
export type AutoApprovalEntryKind = (typeof AUTO_APPROVAL_ENTRY_KINDS)[number];
const AUTO_APPROVAL_SCOPE_PREFIX = "auto_approval:";
/** Value of the one `agent_delegation_on` row an organization can hold. */
export const AGENT_DELEGATION_ENTRY_VALUE = "owner_agent";

function autoApprovalScope(kind: AutoApprovalEntryKind, value: string): string {
	return `${AUTO_APPROVAL_SCOPE_PREFIX}${kind}:${normalizeScopeSegment(value)}`;
}

export interface OrganizationAutoApprovalEntries {
	disabledGroups: string[];
	addedTools: string[];
	removedTools: string[];
}

export async function listOrganizationAutoApproval(
	db: DbClient,
	args: { organizationId: string; nowIso?: string },
): Promise<OrganizationAutoApprovalEntries> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const rows = await db
		.select({ scope: mcpToolApprovalGrants.toolId })
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(
					db,
					args.organizationId,
					args.nowIso ?? new Date().toISOString(),
				),
				sql`${mcpToolApprovalGrants.toolId} LIKE ${`${AUTO_APPROVAL_SCOPE_PREFIX}%`}`,
			),
		)
		.orderBy(mcpToolApprovalGrants.toolId)
		.limit(500);
	const out: OrganizationAutoApprovalEntries = {
		disabledGroups: [],
		addedTools: [],
		removedTools: [],
	};
	for (const { scope } of rows) {
		if (typeof scope !== "string") continue;
		const rest = scope.slice(AUTO_APPROVAL_SCOPE_PREFIX.length);
		const split = rest.indexOf(":");
		const kind = rest.slice(0, split);
		const value = rest.slice(split + 1);
		if (split < 1 || !value) continue;
		const list =
			kind === "group_off"
				? out.disabledGroups
				: kind === "tool_on"
					? out.addedTools
					: kind === "tool_off"
						? out.removedTools
						: null;
		if (list && !list.includes(value)) list.push(value);
	}
	return out;
}

/**
 * Is the organization's "verified agent may brief its tedis" policy on?
 * Off unless an owner or admin switched it on; an unreadable row means off.
 */
export async function isOrganizationAgentDelegationEnabled(
	db: DbClient,
	args: { organizationId: string; nowIso?: string },
): Promise<boolean> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const [row] = await db
		.select({ id: mcpToolApprovalGrants.id })
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(
					db,
					args.organizationId,
					args.nowIso ?? new Date().toISOString(),
				),
				eq(
					mcpToolApprovalGrants.toolId,
					autoApprovalScope(
						"agent_delegation_on",
						AGENT_DELEGATION_ENTRY_VALUE,
					),
				),
			),
		)
		.limit(1);
	return Boolean(row);
}

/**
 * Turn one auto-approval change on or off. Callers check the owner/admin and
 * the critical floor. Turning off expires the row so its history stays
 * readable; adding a tool clears its removal and the reverse. Idempotent.
 */
export async function setOrganizationAutoApprovalEntry(
	db: DbClient,
	args: {
		organizationId: string;
		kind: AutoApprovalEntryKind;
		value: string;
		enabled: boolean;
		reason: string;
		nowIso?: string;
	},
): Promise<void> {
	const mcpToolApprovalGrants = coreTable(db, d1McpToolApprovalGrants);
	const nowIso = args.nowIso ?? new Date().toISOString();
	const scope = autoApprovalScope(args.kind, args.value);
	const opposite =
		args.kind === "tool_on"
			? autoApprovalScope("tool_off", args.value)
			: args.kind === "tool_off"
				? autoApprovalScope("tool_on", args.value)
				: null;
	const expire = (target: string) =>
		db
			.update(mcpToolApprovalGrants)
			.set({ expiresAt: nowIso })
			.where(
				and(
					activeActionTypeOptIns(db, args.organizationId, nowIso),
					eq(mcpToolApprovalGrants.toolId, target),
				),
			);
	if (!args.enabled) {
		await expire(scope);
		return;
	}
	if (opposite) await expire(opposite);
	const [existing] = await db
		.select({ id: mcpToolApprovalGrants.id })
		.from(mcpToolApprovalGrants)
		.where(
			and(
				activeActionTypeOptIns(db, args.organizationId, nowIso),
				eq(mcpToolApprovalGrants.toolId, scope),
			),
		)
		.limit(1);
	if (existing) return;
	await db.insert(mcpToolApprovalGrants).values({
		id: crypto.randomUUID(),
		organizationId: args.organizationId,
		subjectId: ACTION_TYPE_OPT_IN_SUBJECT,
		toolId: scope,
		grantKind: "always",
		reason: args.reason,
	});
}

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
async function isOwnedChannelPublishRoute(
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
const OWNED_CHANNEL_AGENT_MAX_AUTHORIZATION_MS = 7 * 24 * 60 * 60 * 1000;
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
const OWNED_CHANNEL_AUTHORIZATION_AUTHOR_TYPES = [
	"user",
	"external_agent",
	"tedi",
] as const;

export interface ResolveWorkItemAuthorizationArgs {
	organizationId: string;
	subjectId: string;
	websiteCall?: ResolveWorkItemAuthorizationInput["websiteCall"];
	appSlug: string;
	toolId: string;
	args: Record<string, unknown>;
	/** API-internal HMAC key; never accepted from the MCP wire contract. */
	authorizationSigningSecret: string;
	/** Test/diagnostic clock override. The service endpoint always uses now. */
	nowIso?: string;
}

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

function recordFromDbJson(value: unknown): Record<string, unknown> | null {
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

async function verifyOwnedChannelAuthorizationProof(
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

export interface ResolveWorkItemAuthorizationResult {
	approved: boolean;
	reason: string;
	workItemId: string | null;
	authorizationScopeWorkItemId: string | null;
	authorizationCommentId: string | null;
	attemptId: string | null;
	campaignKey: string | null;
	validUntil: string | null;
}

function matchesWebsiteAction(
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

function denied(
	reason: string,
	workItemId: string | null = null,
): ResolveWorkItemAuthorizationResult {
	return {
		approved: false,
		reason,
		workItemId,
		authorizationScopeWorkItemId: null,
		authorizationCommentId: null,
		attemptId: null,
		campaignKey: null,
		validUntil: null,
	};
}

/**
 * Resolve the bounded owned-channel lane at the actual mutation boundary.
 *
 * This is deliberately not a durable wildcard grant. Every publish call must
 * prove all of the following from canonical D1 state in one service-bound
 * resolution: one active claim by the organization's configured publisher tedi, leaf grain, a server-attributed
 * authorization comment on that leaf or a verified ancestor campaign item,
 * strict receipt scope, and current bounded validity.
 *
 * SEPARATION OF DUTIES is the load-bearing property here, NOT the humanness of
 * the authorizer. The rule used to be "owner/admin user principal only", which
 * bought separation for free — a tedi could never be a user — at the cost of
 * making unattended publishing impossible. An accountable non-human principal
 * (a verified external agent, or a DIFFERENT tedi) now qualifies, and the
 * property is enforced directly instead of inferred: an authorization authored
 * by the very tedi that is publishing is refused below. The reviewer
 * authorizes, the author publishes, and neither can do both.
 *
 * A service principal still cannot author a receipt — it carries no
 * accountable identity — and widening `author_type` does not weaken integrity:
 * the HMAC binds commentId + workItemId + orgId + authorId + eventType + body
 * + createdAt, so a forged row is unusable without the signing key. The
 * `author_type` filter is an authority rule, not the integrity mechanism.
 */
export async function resolveWorkItemAuthorization(
	db: DbClient,
	input: ResolveWorkItemAuthorizationArgs,
): Promise<ResolveWorkItemAuthorizationResult> {
	const projects = coreTable(db, d1Projects);
	const tedis = coreTable(db, d1Tedis);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workEvents = coreTable(db, d1WorkEvents);
	const workItems = coreTable(db, d1WorkItems);
	if (input.websiteCall) {
		const now = input.nowIso ?? new Date().toISOString();
		const call = input.websiteCall;
		const rows = await db
			.select({
				attemptId: sql<string>`${workAttempts.id}`.as("website_attempt_id"),
				workItemId: sql<string>`${workItems.id}`.as("website_work_item_id"),
				eventId: sql<string>`${workEvents.id}`.as("website_event_id"),
				authorId: workEvents.actorId,
				acceptedAt: workEvents.occurredAt,
				payload: workEvents.payload,
			})
			.from(workAttempts)
			.innerJoin(
				workItems,
				and(
					eq(workItems.id, workAttempts.workItemId),
					eq(workItems.orgId, input.organizationId),
				),
			)
			.innerJoin(
				workEvents,
				and(
					eq(workEvents.orgId, workItems.orgId),
					eq(workEvents.workItemId, workItems.id),
					eq(workEvents.id, workItems.admissionSpecRevision),
				),
			)
			.where(
				and(
					eq(workAttempts.orgId, input.organizationId),
					eq(workAttempts.executorType, "external_agent"),
					eq(workAttempts.executorId, input.subjectId),
					eq(workAttempts.executorSessionId, call.sessionId),
					isNotNull(workAttempts.admissionId),
					eq(workAttempts.runtimeState, "running"),
					gt(workAttempts.expiresAt, now),
					eq(workItems.disposition, "accepted"),
					isNull(workItems.handedInAt),
					eq(workItems.workKind, "coding"),
					eq(workEvents.eventType, "work.accepted"),
					eq(workEvents.actorType, "user"),
					eq(workEvents.occurredAt, workItems.acceptedAt),
				),
			)
			.limit(2);
		const row = rows[0];
		if (!row || rows.length !== 1) return denied("no_unique_website_attempt");
		const validUntil = Date.parse(row.acceptedAt) + 7 * 24 * 60 * 60 * 1000;
		const receipt = WebsiteAuthorizationSchema.safeParse(
			row.payload?.websiteAuthorization,
		);
		if (!receipt.success || receipt.data.site !== call.site)
			return denied("website_scope_mismatch");
		if (
			!row.authorId ||
			!Number.isFinite(validUntil) ||
			Date.parse(now) >= validUntil ||
			!(await verifyOwnedChannelAuthorizationProof(
				input.authorizationSigningSecret,
				{
					commentId: row.eventId,
					organizationId: input.organizationId,
					workItemId: row.workItemId,
					authorId: row.authorId,
					eventType: "work.accepted",
					body: JSON.stringify(receipt.data),
					createdAt: row.acceptedAt,
				},
				row.payload,
			))
		)
			return denied("no_current_website_authorization");
		if (!matchesWebsiteAction(receipt.data, call.action, input.args))
			return denied("website_argument_scope_mismatch", row.workItemId);
		return {
			approved: true,
			reason: "accepted_website_authorization",
			attemptId: row.attemptId,
			workItemId: row.workItemId,
			authorizationScopeWorkItemId: row.workItemId,
			authorizationCommentId: row.eventId,
			campaignKey: null,
			validUntil: new Date(validUntil).toISOString(),
		};
	}
	if (
		!(await isOwnedChannelPublishRoute(
			db,
			input.organizationId,
			input.appSlug,
			input.toolId,
		))
	) {
		return denied("tool_scope_mismatch");
	}
	const ownedChannel = await getOrganizationOwnedChannel(
		db,
		input.organizationId,
	);
	if (
		!ownedChannel ||
		!ownedChannel.publisherTediId ||
		!ownedChannel.collection
	) {
		return denied("owned_channel_not_configured");
	}
	const publisherTediId = ownedChannel.publisherTediId;
	if (
		input.args.collection !== ownedChannel.collection ||
		typeof input.args.id !== "string" ||
		input.args.id.trim().length === 0 ||
		input.args.publishedAt !== undefined ||
		(input.args.locale !== undefined &&
			(typeof input.args.locale !== "string" ||
				!ownedChannel.locales.includes(input.args.locale)))
	) {
		return denied("argument_scope_mismatch");
	}
	const nowIso = input.nowIso ?? new Date().toISOString();

	const activeAttempts = await db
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

	if (activeAttempts.length === 0) return denied("no_active_tedi_leaf");
	if (activeAttempts.length !== 1) return denied("ambiguous_active_tedi_leaf");
	const activeAttempt = activeAttempts[0];
	if (!activeAttempt) return denied("no_active_tedi_leaf");
	const workItemId = activeAttempt.workItemId;
	if (!workItemId) return denied("no_active_tedi_leaf");
	const attemptId = activeAttempt.attemptId;
	if (!attemptId) return denied("no_active_tedi_attempt", workItemId);

	const authorizationScopes = [
		{
			id: workItemId,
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

	const authorizationScopeIds = authorizationScopes.map((scope) => scope.id);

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

	const nowMs = Date.parse(nowIso);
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
	const latestRevocationMs = verifiedComments.reduce((latest, comment) => {
		if (comment.eventType !== OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT) {
			return latest;
		}
		const occurredAt = Date.parse(comment.createdAt);
		return Number.isFinite(occurredAt) ? Math.max(latest, occurredAt) : latest;
	}, Number.NEGATIVE_INFINITY);
	for (const comment of verifiedComments) {
		if (comment.eventType === OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT)
			continue;
		let json: unknown;
		try {
			json = JSON.parse(comment.body);
		} catch {
			continue;
		}
		const parsed = OwnedChannelAuthorizationReceiptSchema.safeParse(json);
		if (!parsed.success) continue;
		if (
			parsed.data.channel !== ownedChannel.channel ||
			parsed.data.collection !== ownedChannel.collection
		) {
			continue;
		}
		if (!parsed.data.contentIds.includes(input.args.id as string)) continue;
		const authorizationScope = authorizationScopes.find(
			(scope) => scope.id === comment.workItemId,
		);
		if (
			!authorizationScope ||
			authorizationScope.status !== "accepted" ||
			![
				"browser",
				"coding",
				"communication",
				"design",
				"document",
				"finance",
				"incident",
				"legal",
				"operations",
				"other",
				"research",
				"stewardship",
			].includes(authorizationScope.workKind)
		) {
			continue;
		}
		const marketingCampaign = authorizationScope.metadata?.marketingCampaign;
		if (
			!marketingCampaign ||
			typeof marketingCampaign !== "object" ||
			Array.isArray(marketingCampaign) ||
			(marketingCampaign as Record<string, unknown>).key !==
				parsed.data.campaignKey
		) {
			continue;
		}

		const createdAtMs = Date.parse(comment.createdAt);
		const validUntilMs = Date.parse(parsed.data.validUntil);
		if (latestRevocationMs >= createdAtMs) {
			return denied("authorization_revoked", workItemId);
		}
		// Defence in depth: re-derive the ceiling from the receipt's own author
		// type rather than trusting the write path to have applied it. A
		// non-human authorizer's grant is refused here too if it outruns the
		// agent window, so a bypassed or older write path cannot leave a
		// long-lived agent grant standing.
		const maxAuthorizationMs =
			comment.authorType === "user"
				? OWNED_CHANNEL_MAX_AUTHORIZATION_MS
				: OWNED_CHANNEL_AGENT_MAX_AUTHORIZATION_MS;
		if (
			!Number.isFinite(createdAtMs) ||
			!Number.isFinite(validUntilMs) ||
			createdAtMs > nowMs ||
			validUntilMs <= nowMs ||
			validUntilMs > createdAtMs + maxAuthorizationMs
		) {
			continue;
		}

		// Linearization point: all state that can invalidate the decision is
		// re-read in one database snapshot. This includes the exact signed receipt,
		// current ancestry/campaign metadata, the one active publisher leaf + attempt,
		// project state, and every same-or-later reserved revocation event.
		// Cryptographic verification happens only over rows returned by this
		// snapshot, so a revocation inserted before the query can never be missed.
		// Raw: WITH RECURSIVE lineage walk; Drizzle has no recursive CTE builder.
		const linearized = (await db.all(sql`
			/* owned-channel-linearization */
			WITH RECURSIVE lineage(id, parent_work_item_id, depth) AS (
				SELECT id, parent_work_item_id, 0
				FROM work_items
				WHERE id = ${workItemId}
					AND org_id = ${input.organizationId}
				UNION ALL
				SELECT parent.id, parent.parent_work_item_id, lineage.depth + 1
				FROM work_items AS parent
				INNER JOIN lineage ON parent.id = lineage.parent_work_item_id
				WHERE parent.org_id = ${input.organizationId}
					AND parent.project_id = ${activeAttempt.projectId}
					AND lineage.depth < 5
			)
			SELECT
				receipt.id AS "authorizationId",
				receipt.work_item_id AS "authorizationWorkItemId",
				receipt.actor_id AS "authorizationAuthorId",
				${jsonRead(db, sql`receipt.payload`, ["body"])} AS "authorizationBody",
				receipt.event_type AS "authorizationEventType",
				receipt.payload AS "authorizationMetadata",
				receipt.occurred_at AS "authorizationCreatedAt",
				revocation.id AS "revocationId",
				revocation.work_item_id AS "revocationWorkItemId",
				revocation.actor_id AS "revocationAuthorId",
				${jsonRead(db, sql`revocation.payload`, ["body"])} AS "revocationBody",
				revocation.event_type AS "revocationEventType",
				revocation.payload AS "revocationMetadata",
				revocation.occurred_at AS "revocationCreatedAt"
			FROM work_items AS leaf
			INNER JOIN projects AS project
				ON project.id = leaf.project_id
				AND project.org_id = ${input.organizationId}
				AND project.status = 'active'
			INNER JOIN tedis AS publisher
				ON publisher.id = leaf.accountable_owner_id
				AND publisher.organization_id = ${input.organizationId}
				AND publisher.id = ${publisherTediId}
				AND publisher.status = 'active'
			INNER JOIN work_attempts AS attempt
				ON attempt.id = ${attemptId}
				AND attempt.work_item_id = leaf.id
				AND attempt.org_id = ${input.organizationId}
				AND attempt.executor_type = 'tedi'
				AND attempt.executor_id = ${input.subjectId}
				AND attempt.runtime_state IN ('queued', 'running', 'waiting', 'retrying')
				AND (attempt.expires_at IS NULL OR attempt.expires_at > ${nowIso})
			INNER JOIN work_events AS receipt
				ON receipt.id = ${comment.id}
				AND receipt.work_item_id = ${comment.workItemId}
				AND receipt.org_id = ${input.organizationId}
				AND receipt.actor_type = ${comment.authorType}
				AND receipt.actor_id = ${comment.authorId}
				AND receipt.event_type = ${OWNED_CHANNEL_AUTHORIZATION_EVENT}
				AND ${jsonRead(db, sql`receipt.payload`, ["body"])} = ${comment.body}
				AND receipt.occurred_at = ${comment.createdAt}
			INNER JOIN lineage AS authorization_lineage
				ON authorization_lineage.id = receipt.work_item_id
			INNER JOIN work_items AS authorization_scope
				ON authorization_scope.id = receipt.work_item_id
				AND authorization_scope.org_id = ${input.organizationId}
				AND authorization_scope.project_id = leaf.project_id
				AND authorization_scope.disposition = 'accepted'
				AND ${jsonRead(db, sql`authorization_scope.metadata`, ["marketingCampaign", "key"])} = ${parsed.data.campaignKey}
			LEFT JOIN work_events AS revocation
				ON revocation.org_id = ${input.organizationId}
				AND revocation.work_item_id IN (SELECT id FROM lineage)
				AND revocation.actor_type IN (${sql.join(
					OWNED_CHANNEL_AUTHORIZATION_AUTHOR_TYPES.map(
						(authorType) => sql`${authorType}`,
					),
					sql`, `,
				)})
				AND revocation.actor_id IS NOT NULL
				AND revocation.event_type = ${OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT}
				AND revocation.occurred_at >= receipt.occurred_at
			WHERE leaf.id = ${workItemId}
				AND leaf.org_id = ${input.organizationId}
				AND leaf.accountable_owner_id = ${input.subjectId}
				AND leaf.accountable_owner_type = 'tedi'
				AND leaf.accountable_owner_id = ${input.subjectId}
				AND leaf.disposition = 'accepted'
				AND NOT EXISTS (
					SELECT 1
					FROM work_items AS child
					WHERE child.org_id = ${input.organizationId}
						AND child.parent_work_item_id = leaf.id
						AND child.disposition NOT IN ('completed', 'cancelled')
				)
				AND NOT EXISTS (
					SELECT 1
					FROM work_items AS other_leaf
					INNER JOIN projects AS other_project
						ON other_project.id = other_leaf.project_id
						AND other_project.org_id = ${input.organizationId}
						AND other_project.status = 'active'
					INNER JOIN work_attempts AS other_attempt
						ON other_attempt.work_item_id = other_leaf.id
						AND other_attempt.org_id = ${input.organizationId}
						AND other_attempt.executor_type = 'tedi'
						AND other_attempt.executor_id = ${input.subjectId}
						AND other_attempt.runtime_state IN ('queued', 'running', 'waiting', 'retrying')
						AND (
							other_attempt.expires_at IS NULL
							OR other_attempt.expires_at > ${nowIso}
						)
					WHERE other_leaf.id <> leaf.id
						AND other_leaf.org_id = ${input.organizationId}
						AND other_leaf.accountable_owner_id = ${input.subjectId}
						AND other_leaf.accountable_owner_type = 'tedi'
						AND other_leaf.accountable_owner_id = ${input.subjectId}
						AND other_leaf.disposition = 'accepted'
						AND NOT EXISTS (
							SELECT 1
							FROM work_items AS other_child
							WHERE other_child.org_id = ${input.organizationId}
								AND other_child.parent_work_item_id = other_leaf.id
								AND other_child.disposition NOT IN ('completed', 'cancelled')
						)
				)
		`)) as Array<{
			authorizationId: string;
			authorizationWorkItemId: string;
			authorizationAuthorId: string;
			authorizationBody: string;
			authorizationEventType: string;
			authorizationMetadata: unknown;
			authorizationCreatedAt: string;
			revocationId: string | null;
			revocationWorkItemId: string | null;
			revocationAuthorId: string | null;
			revocationBody: string | null;
			revocationEventType: string | null;
			revocationMetadata: unknown;
			revocationCreatedAt: string | null;
		}>;
		const current = linearized[0];
		if (!current) {
			return denied("attempt_no_longer_active", workItemId);
		}
		const currentAuthorizationValid =
			await verifyOwnedChannelAuthorizationProof(
				input.authorizationSigningSecret,
				{
					commentId: current.authorizationId,
					workItemId: current.authorizationWorkItemId,
					organizationId: input.organizationId,
					authorId: current.authorizationAuthorId,
					eventType: OWNED_CHANNEL_AUTHORIZATION_EVENT,
					body: current.authorizationBody,
					createdAt: current.authorizationCreatedAt,
				},
				recordFromDbJson(current.authorizationMetadata),
			);
		if (!currentAuthorizationValid) {
			return denied("authorization_changed", workItemId);
		}
		for (const row of linearized) {
			if (
				!row.revocationId ||
				!row.revocationWorkItemId ||
				!row.revocationAuthorId ||
				!row.revocationBody ||
				!row.revocationCreatedAt
			) {
				continue;
			}
			const validRevocation = await verifyOwnedChannelAuthorizationProof(
				input.authorizationSigningSecret,
				{
					commentId: row.revocationId,
					workItemId: row.revocationWorkItemId,
					organizationId: input.organizationId,
					authorId: row.revocationAuthorId,
					eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
					body: row.revocationBody,
					createdAt: row.revocationCreatedAt,
				},
				recordFromDbJson(row.revocationMetadata),
			);
			if (validRevocation) {
				return denied("authorization_revoked", workItemId);
			}
		}

		return {
			approved: true,
			reason: "active_user_receipt",
			workItemId,
			authorizationScopeWorkItemId: comment.workItemId,
			authorizationCommentId: comment.id,
			attemptId,
			campaignKey: parsed.data.campaignKey,
			validUntil: parsed.data.validUntil,
		};
	}

	// The "_user_" in this reason (and in "active_user_receipt" above) is
	// historical: an authorization may now be authored by an accountable agent
	// too. The strings are kept verbatim because they are stable diagnostic
	// identifiers that show up in logs and denial telemetry.
	return denied("no_current_user_authorization", workItemId);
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
