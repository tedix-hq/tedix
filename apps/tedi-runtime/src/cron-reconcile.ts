import type { CronFirePayload, ScheduleLike } from "./cron-schedule";

/**
 * A policy-pack cron template (the subset {@link planCronReconcile} reads).
 * Structurally compatible with `@tedix/db` `PolicyPackCronTemplate` so the DO
 * can pass loaded templates straight in.
 */
export interface CronTemplateLike {
	name: string;
	/** Cron expression string, e.g. "0 9 * * 1-5". */
	schedule: string;
	message: string;
}

/**
 * Give every platform-managed cron its own conversation history. Reusing the
 * interactive default session made unrelated recurring jobs replay one shared,
 * ever-growing transcript on every fire — pure input-token spend and a source
 * of context contamination.
 */
export function cronTemplateSessionKey(name: string): string {
	const stableName =
		name
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "unnamed";
	return `agent:main:cron:${stableName}`;
}

/**
 * One reconcile step: add a missing template job, or update a changed one.
 * Updates are applied create-before-retire so a transient scheduler failure
 * cannot darken a healthy recurring job.
 */
export type CronReconcileAction =
	| {
			op: "add" | "update";
			name: string;
			expr: string;
			message: string;
			sessionKey: string;
			/** For "update": the existing schedule id to retire after creation. */
			cancelId?: string;
	  }
	| {
			op: "remove";
			name: string;
			cancelId: string;
	  };

export interface CronReconcileApplyReceipt {
	appliedCount: number;
	errors: string[];
}

export interface CronReconcileScheduler {
	cancelSchedule(id: string): Promise<boolean>;
	schedule(
		expr: string,
		payload: CronFirePayload,
		options: { fresh: boolean },
	): Promise<{ id: string }>;
}

/**
 * Apply a reconcile plan without ever cancelling a healthy update target
 * before its replacement exists. If retiring the old row throws, retain the
 * replacement: Agents SDK cancellation deletes first and can then throw while
 * recalculating the alarm, so rollback could delete the only surviving row.
 */
export async function applyCronReconcileActions(
	actions: readonly CronReconcileAction[],
	scheduler: CronReconcileScheduler,
): Promise<CronReconcileApplyReceipt> {
	let appliedCount = 0;
	const errors: string[] = [];
	for (const action of actions) {
		if (action.op === "remove") {
			try {
				// `false` means the row was already absent, which is idempotent
				// success for a desired-state removal.
				await scheduler.cancelSchedule(action.cancelId);
				appliedCount += 1;
			} catch (error) {
				errors.push(
					`${action.op}:${action.name}:${error instanceof Error ? error.message : String(error)}`,
				);
			}
			continue;
		}

		const payload: CronFirePayload = {
			message: action.message,
			name: action.name,
			sessionKey: action.sessionKey,
			expiresAtMs: null,
			source: "template",
		};
		let created: { id: string };
		try {
			created = await scheduler.schedule(action.expr, payload, {
				fresh: action.op === "update",
			});
		} catch (error) {
			errors.push(
				`${action.op}:${action.name}:create:${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}

		if (action.op === "update" && action.cancelId) {
			if (created.id === action.cancelId) {
				errors.push(
					`${action.op}:${action.name}:create:replacement reused prior schedule id`,
				);
				continue;
			}
			try {
				// If the prior row disappeared concurrently (`false`), the newly
				// created replacement is already the only desired schedule.
				await scheduler.cancelSchedule(action.cancelId);
			} catch (error) {
				const retirementError =
					error instanceof Error ? error.message : String(error);
				errors.push(
					`${action.op}:${action.name}:retire_ambiguous:${retirementError};replacement_retained:${created.id}`,
				);
				continue;
			}
		}
		appliedCount += 1;
	}
	return { appliedCount, errors };
}

/** Per-tedi final override layered over its policy pack via `runtime_overrides`. */
export interface TediCronPolicyOverrides {
	disableCognitiveDefaults?: boolean;
	disabledCognitiveCronNames?: readonly string[];
	cronTemplates?: readonly CronTemplateLike[];
}

/**
 * Apply a tedi-local cron policy after the shared pack has been resolved.
 * This final per-worker authority can suppress a template that the shared
 * pack explicitly contains, without
 * forcing unrelated tedis onto a cloned policy pack.
 */
export function applyTediCronPolicyOverrides(
	templates: readonly CronTemplateLike[],
	overrides?: TediCronPolicyOverrides | null,
): CronTemplateLike[] {
	if (!overrides) return templates.filter(isSchedulableCronTemplate);
	const disabled = new Set(overrides.disabledCognitiveCronNames ?? []);
	const byName = new Map<string, CronTemplateLike>();
	if (!overrides.disableCognitiveDefaults) {
		for (const template of templates) {
			if (isSchedulableCronTemplate(template) && !disabled.has(template.name)) {
				byName.set(template.name, template);
			}
		}
	}
	for (const template of overrides.cronTemplates ?? []) {
		if (isSchedulableCronTemplate(template)) {
			byName.set(template.name, template);
		}
	}
	return [...byName.values()];
}

/**
 * Whether a policy-pack cron template is complete enough to actually schedule:
 * a non-blank name and message, and a structurally-valid cron expression (5
 * fields, or 6 with a seconds column). Invalid templates are dropped before
 * reaching the scheduler, where an invalid expression could abort the pass.
 */
function isSchedulableCronTemplate(
	t: CronTemplateLike | null | undefined,
): boolean {
	if (!t || typeof t.name !== "string" || t.name.trim().length === 0) {
		return false;
	}
	if (typeof t.schedule !== "string" || t.schedule.trim().length === 0) {
		return false;
	}
	if (typeof t.message !== "string" || t.message.trim().length === 0) {
		return false;
	}
	const fields = t.schedule.trim().split(/\s+/).length;
	return fields === 5 || fields === 6;
}

/**
 * Pure, name-keyed reconcile plan for policy-pack cron templates against the
 * existing `onCronFire` schedules (caller filters `existing` to
 * `callback === "onCronFire"`). For each template: add-if-missing,
 * update-if (cron expr or message changed), leave-otherwise. Idempotent — a
 * second run with the same inputs returns `[]`. Name-keying (never id) is what
 * makes it clobber-safe: re-adds mint fresh ids, so keying on id would loop.
 * Invalid/incomplete templates are skipped. The caller applies the actions via
 * the Agents-SDK scheduler.
 *
 * D1 policy packs and per-tedi overrides are the scheduling authority.
 * Omitting a template removes its managed schedule; no defaults are injected.
 */
export function planCronReconcile(
	templates: readonly CronTemplateLike[],
	existing: readonly ScheduleLike[],
	options?: { forceUpdate?: boolean; removeStale?: boolean },
): CronReconcileAction[] {
	const byName = new Map<string, ScheduleLike>();
	for (const s of existing) {
		const name = (s.payload as Partial<CronFirePayload> | null | undefined)
			?.name;
		if (name) byName.set(name, s);
	}
	const actions: CronReconcileAction[] = [];
	const desiredNames = new Set(
		templates
			.filter(isSchedulableCronTemplate)
			.map((template) => template.name),
	);
	if (options?.removeStale !== false) {
		for (const [name, schedule] of byName) {
			const payload = schedule.payload as Partial<CronFirePayload> | null;
			if (payload?.source === "template" && !desiredNames.has(name)) {
				actions.push({ op: "remove", name, cancelId: schedule.id });
			}
		}
	}
	for (const t of templates) {
		if (!t?.name || !t?.schedule || !t?.message) continue;
		const sessionKey = cronTemplateSessionKey(t.name);
		const cur = byName.get(t.name);
		if (!cur) {
			actions.push({
				op: "add",
				name: t.name,
				expr: t.schedule,
				message: t.message,
				sessionKey,
			});
			continue;
		}
		const curExpr = cur.type === "cron" ? cur.cron : undefined;
		const curMsg = (cur.payload as Partial<CronFirePayload> | null | undefined)
			?.message;
		const curSessionKey = (
			cur.payload as Partial<CronFirePayload> | null | undefined
		)?.sessionKey;
		if (
			options?.forceUpdate === true ||
			curExpr !== t.schedule ||
			curMsg !== t.message ||
			curSessionKey !== sessionKey
		) {
			actions.push({
				op: "update",
				name: t.name,
				expr: t.schedule,
				message: t.message,
				sessionKey,
				cancelId: cur.id,
			});
		}
	}
	return actions;
}
