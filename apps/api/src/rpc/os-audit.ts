/**
 * Audit emission for Tedix OS and organization settings.
 *
 * Workspace, gadget, output, blueprint, collaboration, share and approval-rule
 * lifecycle are governance events: "who archived this workspace", "who minted
 * that share link", "who turned auto-approval on" must be answerable from
 * `audit_events`, not only from the execution-receipt table (which projects
 * runs, never authoring or policy changes).
 *
 * WHY A MIDDLEWARE, NOT ~30 CALL SITES
 * ------------------------------------
 * The gap this closes happened because emission was per-handler and therefore
 * optional: five OS routers shipped with zero `emitAuditEvent` calls and
 * nothing failed. Emission lives here instead, applied once per router builder,
 * so a verb added later is covered by construction — and if it is NOT in the
 * registry (`os-audit-*.ts`), `os-audit.coverage.test.ts` fails, which is what makes
 * "silently ships without audit" impossible rather than merely discouraged.
 *
 * READS CANNOT BE WIRED (structural, not conventional)
 * ----------------------------------------------------
 * Two independent gates, neither of which relies on anyone remembering:
 *  1. Runtime — `isMutatingProcedure` reads the procedure's own declared
 *     OpenAPI method and only POST/PUT/PATCH/DELETE reaches the write path.
 *     A GET procedure wired into a registry by mistake emits nothing.
 *  2. Build — the coverage test asserts every registry key resolves to a
 *     contract leaf whose declared method is a mutating one, so wiring a read
 *     is a red test rather than a polluted audit table.
 *
 * FAILURE POLICY: FAIL-SOFT, NEVER SILENT
 * ---------------------------------------
 * The audit insert is a separate D1 statement — it is never part of the
 * mutation's own `db.batch()`, so it cannot roll the mutation back. By the time
 * it runs the write has already committed. Throwing here would therefore report
 * failure for work that actually happened, which is strictly worse than a
 * recorded gap: the caller retries and double-writes. So emission is awaited
 * (never `waitUntil` — the row must be readable by an immediately following
 * `audit.get_audit_by_resource`) and every failure is caught and logged at
 * error level with the action and resource that were lost. This follows the
 * repo's most recent, explicitly reasoned precedent — `tedis/crud.ts` and
 * `tedis/runtime.ts` both state "never let audit I/O mask the real outcome".
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { os as orpc } from "@orpc/server";
import type { BaseContext } from "./context";
import { fields, text, type Fields } from "./os-audit-extract";

/** The validated input and the raw handler output of one procedure call. */
export interface OsAuditFrame {
	readonly input: Fields;
	readonly output: Fields;
	readonly context?: BaseContext;
}

export interface OsAuditSpec {
	/** `os.{noun}.{verb_past}` — the repo's dominant audit action dialect. */
	readonly action: string;
	/** Target already authorized by the successful handler (platform callers may name another org). */
	readonly organizationId?: (
		frame: OsAuditFrame,
	) => string | undefined | Promise<string | undefined>;
	/** Exact string `audit.get_audit_by_resource` matches on. */
	readonly resourceType: string;
	/**
	 * The id a caller would naturally look the event up by.
	 *
	 * Returning a `string` means "one row"; `undefined` is an extraction bug and
	 * is logged, with the row still written (so `audit.search` by action keeps
	 * the event) rather than dropped. Returning an ARRAY means "exactly these
	 * rows" and an empty array is a legitimate no-op, not a failure.
	 */
	readonly resourceId: (
		frame: OsAuditFrame,
	) => string | readonly string[] | undefined;
	/** Extra context. Declared per verb — never the raw output (secrets). */
	readonly metadata?: (frame: OsAuditFrame) => Fields;
}

/**
 * Contract paths (dotted, without the namespace segment) to what they emit.
 *
 * Keyed by the longest matching suffix of the procedure path, because oRPC
 * reports `["osWorkspaces","gadgets","create"]` over HTTP but
 * `["gadgets","create"]` through `createRouterClient` — which is how every OS
 * test calls in. Keying on the full path would make the audit dead in tests
 * while looking wired.
 */
export type OsAuditRegistry = Readonly<
	Record<string, OsAuditSpec | readonly OsAuditSpec[]>
>;

/**
 * Stamped by `apps/os/src/lib/webmcp/attribution.ts` on requests issued while
 * a native WebMCP tool execute is in flight (constant duplicated there — apps
 * cannot import each other and the string is the wire contract). Telemetry
 * metadata only: it grants nothing, so worker-kit's inbound trust-header
 * hygiene deliberately forwards it. Never let it influence authorization.
 */
const WEBMCP_INVOCATION_HEADER = "X-Tedix-Webmcp-Invocation";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `{ webmcpInvocationId, agentInitiated: true }` when the request carries a
 * well-formed WebMCP invocation id; `{}` otherwise. The value is
 * client-claimed, so anything but an exact UUID is ignored rather than stored
 * — a malformed value must not become operator-readable audit content.
 */
function webMcpAttribution(headers: Headers): Fields {
	const value = headers.get(WEBMCP_INVOCATION_HEADER);
	if (value === null || !UUID_PATTERN.test(value)) return {};
	return { webmcpInvocationId: value.toLowerCase(), agentInitiated: true };
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/** Methods that may write an audit row. Anything else (GET, unknown) may not. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The declared OpenAPI method of a contract or implemented procedure. */
export function procedureMethod(procedure: unknown): string | undefined {
	const definition = fields(fields(procedure)["~orpc"]);
	return text(fields(fields(definition.meta)["~openapi"]).method);
}

function isMutatingProcedure(procedure: unknown): boolean {
	const method = procedureMethod(procedure);
	return method !== undefined && MUTATING_METHODS.has(method);
}

/** Longest-suffix match, so namespaced and bare procedure paths both resolve. */
export function lookupOsAuditSpecs(
	registry: OsAuditRegistry,
	path: readonly string[],
): readonly OsAuditSpec[] {
	for (let index = 0; index < path.length; index += 1) {
		const entry = registry[path.slice(index).join(".")];
		if (entry === undefined) continue;
		return Array.isArray(entry)
			? (entry as readonly OsAuditSpec[])
			: [entry as OsAuditSpec];
	}
	return [];
}

async function recordOsAuditRows(
	context: BaseContext,
	specs: readonly OsAuditSpec[],
	frame: OsAuditFrame,
): Promise<void> {
	try {
		// Lazy, matching the canonical call site in `organizations.ts`: keeps the
		// audit/query graph off any path that merely imports this module.
		const [{ auditActor, emitAuditEvent }, { requireOrgId }] =
			await Promise.all([import("./audit-helpers"), import("./org-scope")]);
		// Actor attribution always comes from the authenticated context.
		const actor = auditActor(context);
		const ipAddress = context.headers.get("CF-Connecting-IP");
		const userAgent = context.headers.get("User-Agent");
		const webmcpAttribution = webMcpAttribution(context.headers);
		for (const spec of specs) {
			const resolved = spec.resourceId(frame);
			const resourceIds =
				typeof resolved === "string" || resolved === undefined
					? [resolved]
					: resolved;
			for (const resourceId of resourceIds) {
				if (resourceId === undefined) {
					console.error(
						`[OsAudit] ${spec.action}: no ${spec.resourceType} id resolved; the event is recorded without one and is not retrievable by resource`,
					);
				}
				// Per-ROW, not per-call: `blueprints.instantiate` writes two rows
				// (the new workspace and the source blueprint) and a single outer
				// catch would drop the second because the first failed. Each row
				// is an independent governance fact.
				try {
					await emitAuditEvent(context.db, {
						organizationId:
							(await spec.organizationId?.(frame)) ?? requireOrgId(context),
						actorId: actor.actorId,
						actorType: actor.actorType,
						action: spec.action,
						resourceType: spec.resourceType,
						resourceId,
						metadata: {
							// Spec metadata FIRST so actor metadata cannot be shadowed
							// by it. Accountability — who did this — must never be
							// overwritable by domain data that happens to reuse a key
							// like `email` or `sessionId`. The WebMCP attribution sits
							// between the two: it may not be shadowed by domain data
							// either, but actor identity still outranks everything.
							...(spec.metadata?.(frame) ?? {}),
							...webmcpAttribution,
							...actor.actorMetadata,
						},
						ipAddress,
						userAgent,
					});
				} catch (error) {
					console.error(
						`[OsAudit] Lost governance event ${spec.action} for ${spec.resourceType} ${resourceId ?? "(unresolved)"}`,
						{ exception: safeExceptionTopology(error) },
					);
				}
			}
		}
	} catch (error) {
		// Fail-soft by design (see the module header) — but never silent.
		console.error(
			`[OsAudit] Lost governance event(s) ${specs
				.map((spec) => spec.action)
				.join(", ")}`,
			{ exception: safeExceptionTopology(error) },
		);
	}
}

/**
 * Emit the registry's audit rows for every mutating procedure under a builder.
 *
 * Apply on the router's authenticated/authorized builder alias; a guard that
 * throws propagates through `next()` and nothing is written, and a handler that
 * throws never reaches the emission either.
 */
export function osAudit(registry: OsAuditRegistry) {
	return orpc
		.$context<BaseContext>()
		.middleware(async (options, input: unknown) => {
			const specs = isMutatingProcedure(options.procedure)
				? lookupOsAuditSpecs(registry, options.path)
				: [];
			const result = await options.next({ context: options.context });
			if (specs.length > 0) {
				await recordOsAuditRows(options.context, specs, {
					input: fields(input),
					output: fields((result as { output?: unknown }).output),
					context: options.context,
				});
			}
			return result;
		});
}
