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
 * The declared method limits emission to mutations and explicitly registered
 * sensitive GETs, such as a secret reveal. The coverage test checks that each
 * registration matches its contract method.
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
import {
	os as orpc,
	type RouterContract,
	walkProcedureContractsSync,
} from "@orpc/server";
import type { BaseContext } from "./context";
import { fields, type Fields } from "./os-audit-extract";
import { optionalString } from "@tedix/worker-kit/text";

/** The validated input and the raw handler output of one procedure call. */
export interface OsAuditFrame {
	readonly input: Fields;
	readonly output: Fields;
	readonly context?: BaseContext;
}

export interface OsAuditSpec {
	/** `os.{noun}.{verb_past}` — the repo's dominant audit action dialect. */
	readonly action: string;
	/** Opt in when a GET discloses sensitive data that requires an audit row. */
	readonly auditOnGet?: true;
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
	/** Extra context for the row's resource. Declared per verb — never the raw output. */
	readonly metadata?: (frame: OsAuditFrame, resourceId?: string) => Fields;
}

export const osAuditContract = Symbol("osAuditContract");

/**
 * Contract paths (dotted, without the namespace segment) to what they emit.
 *
 * Keyed by the longest matching suffix of the procedure path, because oRPC
 * reports `["osWorkspaces","gadgets","create"]` over HTTP but
 * `["gadgets","create"]` through `createRouterClient`. A bound contract also
 * supplies the path when a direct call omits it.
 */
export type OsAuditRegistry = Readonly<
	Record<string, OsAuditSpec | readonly OsAuditSpec[]> & {
		[osAuditContract]?: RouterContract;
	}
>;

const contractPaths = new WeakMap<RouterContract, WeakMap<object, string[]>>();

function contractProcedurePath(contract: RouterContract, meta: object) {
	let paths = contractPaths.get(contract);
	if (!paths) {
		const index = new WeakMap<object, string[]>();
		walkProcedureContractsSync(contract, (leaf, path) => {
			const key = leaf["~orpc"].meta;
			// Ambiguous metadata must not select an unrelated procedure's rule.
			index.set(key, index.has(key) ? [] : path);
		});
		paths = index;
		contractPaths.set(contract, paths);
	}
	return paths.get(meta) ?? [];
}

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

/** Methods that may write an audit row without the sensitive GET opt-in. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The declared OpenAPI method of a contract or implemented procedure. */
export function procedureMethod(procedure: unknown): string | undefined {
	const definition = fields(fields(procedure)["~orpc"]);
	return optionalString(fields(fields(definition.meta)["~openapi"]).method);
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
		const [{ auditActor, emitAuditEvent, emitAuditEvents }, { requireOrgId }] =
			await Promise.all([import("./audit-helpers"), import("./org-scope")]);
		// Actor attribution always comes from the authenticated context.
		const actor = auditActor(context);
		const ipAddress = context.headers.get("CF-Connecting-IP");
		const userAgent = context.headers.get("User-Agent");
		const webmcpAttribution = webMcpAttribution(context.headers);
		for (const spec of specs) {
			let resolved: ReturnType<OsAuditSpec["resourceId"]>;
			try {
				resolved = spec.resourceId(frame);
				if (resolved === undefined) {
					console.error(
						`[OsAudit] ${spec.action}: no ${spec.resourceType} id resolved; the event is recorded without one and is not retrievable by resource`,
					);
				}
			} catch (error) {
				console.error(
					`[OsAudit] ${spec.action}: ${spec.resourceType} id lookup failed; recording without a resource id`,
					{ exception: safeExceptionTopology(error) },
				);
				resolved = undefined;
			}
			const resourceIds =
				typeof resolved === "string" || resolved === undefined
					? [resolved]
					: resolved;
			const event = async (resourceId: string | undefined) => ({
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
					...(spec.metadata?.(frame, resourceId) ?? {}),
					...webmcpAttribution,
					...actor.actorMetadata,
				},
				ipAddress,
				userAgent,
			});
			if (resourceIds.length > 1 && Array.isArray(frame.output.applied)) {
				try {
					await emitAuditEvents(
						context.db,
						await Promise.all(resourceIds.map(event)),
					);
					continue;
				} catch (error) {
					console.error(
						`[OsAudit] Could not batch ${spec.action}; retrying per resource`,
						{ exception: safeExceptionTopology(error) },
					);
				}
			}
			for (const resourceId of resourceIds) {
				try {
					await emitAuditEvent(context.db, await event(resourceId));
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
 * Emit the registry's audit rows after a mutation or a sensitive GET succeeds.
 *
 * Apply on the router's authenticated/authorized builder alias; a guard that
 * throws propagates through `next()` and nothing is written, and a handler that
 * throws never reaches the emission either.
 */
export function osAudit(
	registry: OsAuditRegistry,
	contract = registry[osAuditContract],
) {
	return orpc
		.$context<BaseContext>()
		.middleware(async (options, input: unknown) => {
			const method = procedureMethod(options.procedure);
			// A direct oRPC call has no path. The implementer retains the
			// contract leaf's metadata object on the procedure.
			const path =
				options.path.length === 0 && contract
					? contractProcedurePath(contract, options.procedure["~orpc"].meta)
					: options.path;
			const specs = lookupOsAuditSpecs(registry, path).filter((spec) =>
				spec.auditOnGet
					? method === "GET"
					: method !== undefined && MUTATING_METHODS.has(method),
			);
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
