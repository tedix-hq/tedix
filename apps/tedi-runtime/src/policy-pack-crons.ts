import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { serializeException } from "@tedix/worker-kit/logger";
import { getTediRuntimePolicy } from "@tedix/db/queries/tedi-runtime-bootstrap";
import {
	applyCronReconcileActions,
	applyTediCronPolicyOverrides,
	type CronTemplateLike,
	planCronReconcile,
} from "./cron-reconcile";
import { protectedCronNameError } from "./cron-schedule-policy";
import type { ScheduleLike } from "./cron-schedule";
import type {
	RuntimeCronHost,
	PolicyCronReconcileReceipt,
} from "./runtime-cron";

const CRON_RECONCILE_RETRY_MS = 60_000;

/**
 * Trigger policy-pack cron reconciliation off the hot path, once successfully
 * per DO instance. After a failure, retry on the first eligible wake.
 */
export function maybeReconcileCrons(host: RuntimeCronHost): void {
	if (host.cronReconcileDone || Date.now() < host.cronReconcileRetryAt) return;
	if (!host.identityValue(host.state.tediId)) return;
	host.cronReconcileDone = true;
	const deferRetry = () => {
		host.cronReconcileRetryAt = Date.now() + CRON_RECONCILE_RETRY_MS;
		host.cronReconcileDone = false;
	};
	void host.reconcilePolicyPackCrons().then((receipt) => {
		if (!receipt.ok) deferRetry();
	}, deferRetry);
}

/**
 * Load this tedi's policy-pack `cronPolicy.cronTemplates` from D1 (the
 * canonical source). Fail-soft: any missing pack / parse error returns `[]`.
 * Single indexed join, read-only — no network, no hot-path risk.
 */
export async function loadPolicyPackCronTemplates(
	host: RuntimeCronHost,
	tediId: string,
): Promise<
	| { ok: true; templates: CronTemplateLike[] }
	| { ok: false; templates: CronTemplateLike[]; error: string }
> {
	try {
		const row = await getTediRuntimePolicy(coreQueryDb(host.env), tediId);
		const def = row?.definition
			? ((typeof row.definition === "string"
					? JSON.parse(row.definition)
					: row.definition) as {
					cronPolicy?: {
						cronTemplates?: CronTemplateLike[];
					};
				} | null)
			: null;
		const cronPolicy = def?.cronPolicy;
		const runtimeOverrides = row?.runtimeOverrides
			? ((typeof row.runtimeOverrides === "string"
					? JSON.parse(row.runtimeOverrides)
					: row.runtimeOverrides) as {
					cronPolicy?: {
						cronTemplates?: CronTemplateLike[];
						disableCognitiveDefaults?: boolean;
						disabledCognitiveCronNames?: unknown;
					};
				} | null)
			: null;
		const packTemplates = Array.isArray(cronPolicy?.cronTemplates)
			? (cronPolicy?.cronTemplates ?? [])
			: [];
		const tediCronPolicy = runtimeOverrides?.cronPolicy;
		return {
			ok: true,
			templates: applyTediCronPolicyOverrides(packTemplates, {
				disableCognitiveDefaults:
					tediCronPolicy?.disableCognitiveDefaults === true,
				disabledCognitiveCronNames: Array.isArray(
					tediCronPolicy?.disabledCognitiveCronNames,
				)
					? tediCronPolicy.disabledCognitiveCronNames.filter(
							(name): name is string => typeof name === "string",
						)
					: undefined,
				cronTemplates: Array.isArray(tediCronPolicy?.cronTemplates)
					? tediCronPolicy.cronTemplates
					: undefined,
			}),
		};
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		console.warn(
			`[isolate.cron-reconcile] load templates failed for ${tediId}`,
			{ exception: serializeException(err) },
		);
		// Unknown policy cannot authorize additions or removals. Preserve installed
		// schedules and report degraded state.
		return {
			ok: false,
			templates: [],
			error,
		};
	}
}

/**
 * Agent-tool mutation guard for policy-protected cron names. Reads
 * `cronPolicy.protectedCronNames` from the tedi's policy pack (D1) — the
 * admin-owned, config-driven source; the in-session tool can never set it.
 * FAIL-CLOSED: if protection state is unreadable, the mutation is refused
 * (removes are rare and retryable; silently allowing deletion during a D1
 * blip would defeat the rail). Returns null when admissible.
 */
export async function cronProtectionError(
	host: RuntimeCronHost,
	name: string | null | undefined,
	action: "remove" | "replace",
): Promise<string | null> {
	const target = (name ?? "").trim();
	if (!target) return null;
	const tediId = host.identityValue(host.state.tediId);
	if (!tediId)
		return `tedi identity is unavailable; retry the ${action} shortly`;
	let protectedNames: string[];
	try {
		const row = await getTediRuntimePolicy(coreQueryDb(host.env), tediId);
		const def = row?.definition
			? ((typeof row.definition === "string"
					? JSON.parse(row.definition)
					: row.definition) as {
					cronPolicy?: { protectedCronNames?: unknown };
				} | null)
			: null;
		const names = def?.cronPolicy?.protectedCronNames;
		protectedNames = Array.isArray(names)
			? names.filter((n): n is string => typeof n === "string")
			: [];
	} catch (err) {
		console.warn("[isolate.cron] protection read failed (fail-closed)", {
			exception: exceptionTopology(err),
		});
		return `cron protection state is temporarily unreadable; retry the ${action} shortly`;
	}
	return protectedCronNameError(target, protectedNames, action);
}

/**
 * Reconcile policy-pack cron templates onto this DO's SDK scheduler so D1 is
 * the canonical, drift-free source for tedi crons (vs the in-session `cron`
 * tool, whose adds live only on whichever instance ran them). NAME-keyed via
 * {@link planCronReconcile}: add-if-missing / update-if-changed / leave-else,
 * idempotent across restarts. Only touches `onCronFire` schedules — the
 * framework `isolate-*` maintenance tasks ({@link getScheduledTasks}) are left
 * alone. Fully fail-soft: never throws into startup or a turn.
 */
export function reconcilePolicyPackCrons(
	host: RuntimeCronHost,
	options: { forceUpdate?: boolean } = {},
): Promise<PolicyCronReconcileReceipt> {
	const result = host.cronReconcileQueue.then(() =>
		host.reconcilePolicyPackCronsNow(options),
	);
	host.cronReconcileQueue = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

export async function reconcilePolicyPackCronsNow(
	host: RuntimeCronHost,
	options: { forceUpdate?: boolean } = {},
): Promise<PolicyCronReconcileReceipt> {
	const forceUpdate = options.forceUpdate === true;
	try {
		const tediId = host.identityValue(host.state.tediId);
		if (!tediId) {
			return {
				ok: false,
				forceUpdate,
				templateCount: 0,
				existingCount: 0,
				plannedCount: 0,
				appliedCount: 0,
				actions: [],
				errors: ["tedi identity is unavailable"],
			};
		}
		const templateLoad = await host.loadPolicyPackCronTemplates(tediId);
		const templates = templateLoad.templates;
		const existing = (await host.listSchedules()).filter(
			(s) => s.callback === "onCronFire",
		) as unknown as ScheduleLike[];
		const actions = planCronReconcile(templates, existing, {
			forceUpdate,
			removeStale: templateLoad.ok,
		});
		const applied = await applyCronReconcileActions(actions, {
			cancelSchedule: (id) => host.cancelSchedule(id),
			schedule: (expr, payload, options) =>
				host.schedule(
					expr,
					"onCronFire",
					payload,
					// agents@0.19 cron schedule() deduplicates identical
					// callback+expr+payload by default. An update must mint a
					// distinct id before the prior row can be retired.
					options.fresh ? { idempotent: false } : undefined,
				),
		});
		const errors = [
			...(templateLoad.ok ? [] : [`policy_read:${templateLoad.error}`]),
			...applied.errors,
		];
		if (actions.length) {
			console.log(
				`[isolate.cron-reconcile] applied ${applied.appliedCount}/${actions.length} policy-pack cron action(s) for ${host.state.slug}`,
			);
		}
		return {
			ok: errors.length === 0,
			forceUpdate,
			templateCount: templates.length,
			existingCount: existing.length,
			plannedCount: actions.length,
			appliedCount: applied.appliedCount,
			actions: actions.map(({ op, name }) => ({ op, name })),
			errors,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.warn("[isolate.cron-reconcile] reconcile failed (no-op):", message);
		return {
			ok: false,
			forceUpdate,
			templateCount: 0,
			existingCount: 0,
			plannedCount: 0,
			appliedCount: 0,
			actions: [],
			errors: [message],
		};
	}
}
