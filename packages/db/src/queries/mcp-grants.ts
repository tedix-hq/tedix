/**
 * MCP tool-approval grant query helpers.
 *
 * Isolated MCP-gateway grant layer for `apps/mcp/src/mcp/destructive-approval.ts`'s
 * `requireDestructiveToolApproval`. See `../schema/mcp-governance.ts` for the
 * scope model and the explicit "do not converge with the kernel write-proposal
 * approval system" note.
 */

import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { mcpToolApprovalGrants } from "../schema-pg/tables/mcp";
import { pgTextArray } from "../core-store/pg-sql";
import {
	type McpToolApprovalGrant,
	type McpToolApprovalGrantKind,
} from "../schema/mcp-governance";

interface WorkspaceConnectionGrantScope {
	organizationId: string;
	workspaceId: string;
	resourceId: string;
	accountRevisionDigest: string;
}

interface WorkspaceConnectionOperation {
	toolRowId: string;
	definitionDigest: string;
}

function workspaceConnectionSubject(workspaceId: string) {
	return `workspace_connection:${workspaceId}`;
}

function workspaceConnectionOperation(
	scope: WorkspaceConnectionGrantScope,
	operation: WorkspaceConnectionOperation,
) {
	return `workspace_connection:${JSON.stringify([
		scope.resourceId,
		scope.accountRevisionDigest,
		operation.toolRowId,
		operation.definitionDigest,
	])}`;
}

/** Records the exact operations a workspace owner reviewed together. */
export async function recordWorkspaceConnectionGrant(
	db: DbQueryClient,
	scope: WorkspaceConnectionGrantScope,
	operations: readonly WorkspaceConnectionOperation[],
	reviewerId: string,
) {
	const grantId = crypto.randomUUID();
	const keys = new Set(
		operations.map((operation) =>
			workspaceConnectionOperation(scope, operation),
		),
	);
	if (!keys.size) throw new Error("A permission must name an operation");
	await db.insert(mcpToolApprovalGrants).values(
		[...keys].map((toolId, index) => ({
			id: `${grantId}:${index}`,
			organizationId: scope.organizationId,
			subjectId: workspaceConnectionSubject(scope.workspaceId),
			toolId,
			grantKind: "always" as const,
			reason: `Reviewed by user:${reviewerId}`,
		})),
	);
	return grantId;
}

/** The caller must first verify actor access to the live workspace and resource. */
export async function findWorkspaceConnectionGrant(
	db: DbQueryClient,
	scope: WorkspaceConnectionGrantScope,
	operation: WorkspaceConnectionOperation,
) {
	const [grant] = await db
		.select({
			id: mcpToolApprovalGrants.id,
			reason: mcpToolApprovalGrants.reason,
		})
		.from(mcpToolApprovalGrants)
		.where(
			and(
				eq(mcpToolApprovalGrants.organizationId, scope.organizationId),
				eq(
					mcpToolApprovalGrants.subjectId,
					workspaceConnectionSubject(scope.workspaceId),
				),
				eq(
					mcpToolApprovalGrants.toolId,
					workspaceConnectionOperation(scope, operation),
				),
				eq(mcpToolApprovalGrants.grantKind, "always"),
				isNull(mcpToolApprovalGrants.expiresAt),
				isNull(mcpToolApprovalGrants.consumedAt),
			),
		)
		.orderBy(mcpToolApprovalGrants.createdAt, mcpToolApprovalGrants.id)
		.limit(1);
	return grant;
}

/** Withdraws the whole review receipt in one write, without removing history. */
export async function revokeWorkspaceConnectionGrant(
	db: DbQueryClient,
	scope: Pick<WorkspaceConnectionGrantScope, "organizationId" | "workspaceId">,
	grantId: string,
) {
	await db
		.update(mcpToolApprovalGrants)
		.set({ expiresAt: new Date().toISOString() })
		.where(
			and(
				eq(mcpToolApprovalGrants.organizationId, scope.organizationId),
				eq(
					mcpToolApprovalGrants.subjectId,
					workspaceConnectionSubject(scope.workspaceId),
				),
				sql`split_part(${mcpToolApprovalGrants.id}, ':', 1) = ${grantId}`,
				isNull(mcpToolApprovalGrants.expiresAt),
			),
		);
}

/** Trim + lowercase a scope segment. Keeps matching case-insensitive and
 * whitespace-insensitive without ever doing substring/prefix comparison. */
export function normalizeScopeSegment(value: string): string {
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
	const now = args.nowIso ?? new Date().toISOString();
	const candidates = buildGrantScopeCandidates(args.appSlug, args.toolId);
	const rows = await db
		.select()
		.from(mcpToolApprovalGrants)
		.where(
			and(
				eq(mcpToolApprovalGrants.organizationId, args.organizationId),
				eq(mcpToolApprovalGrants.subjectId, args.subjectId),
				sql`${mcpToolApprovalGrants.toolId} = ANY(${pgTextArray(candidates)}::text[])`,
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
