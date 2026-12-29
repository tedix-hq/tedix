import type { CronFirePayload, ScheduleLike } from "./cron-schedule";

/**
 * Which existing schedules a named `add` should supersede (cancel) first.
 *
 * The interactive `cron` add path is not idempotent by name: re-adding a cron
 * with a name that already exists mints a fresh schedule and leaves the old one
 * firing, accumulating same-DO duplicates (the reconcile path,
 * `planCronReconcile`, already dedups by name — this brings `add` to parity).
 * Returns the ids of every existing `onCronFire` schedule whose payload name
 * matches, so the caller can retire them after a replacement is durably
 * created — upsert semantics without a dark window. An empty/absent name
 * matches nothing (never mass-cancel).
 */
export function cronSchedulesSupersededByName(
	name: string | null | undefined,
	existing: readonly ScheduleLike[],
): string[] {
	const target = (name ?? "").trim();
	if (!target) return [];
	return existing
		.filter((s) => s.callback === "onCronFire")
		.filter(
			(s) =>
				(s.payload as Partial<CronFirePayload> | null | undefined)?.name ===
				target,
		)
		.map((s) => s.id);
}

export type ConversationalScheduleSpec =
	| { kind: "at"; at: Date }
	| { kind: "every"; everySeconds: number }
	| { kind: "cron"; expr: string };

export interface ConversationalScheduleWriter {
	create(
		spec: ConversationalScheduleSpec,
		payload: CronFirePayload,
		options: { fresh: boolean },
	): Promise<{ id: string }>;
	cancel(id: string): Promise<boolean>;
}

export interface ConversationalScheduleWriteReceipt {
	created: { id: string };
	retiredIds: string[];
	retirementErrors: string[];
}

export interface ConversationalScheduleCreationReceipt {
	ok: true;
	status: "created" | "created_degraded";
	created: { id: string; sessionTarget: string };
	job: Record<string, unknown>;
	retiredIds: string[];
	degraded?: true;
	retirementErrors?: string[];
}

/** Stable additive receipt for callers that need to distinguish creation from cleanup. */
export function conversationalScheduleCreationReceipt(
	write: ConversationalScheduleWriteReceipt,
	job: Record<string, unknown>,
	sessionKey: string,
): ConversationalScheduleCreationReceipt {
	const degraded = write.retirementErrors.length > 0;
	return {
		ok: true,
		status: degraded ? "created_degraded" : "created",
		created: { id: write.created.id, sessionTarget: sessionKey },
		job,
		retiredIds: write.retiredIds,
		...(degraded
			? { degraded: true as const, retirementErrors: write.retirementErrors }
			: {}),
	};
}

/**
 * Create-before-retire upsert for a named conversational schedule.
 *
 * Cloudflare schedule creation can fail transiently and cancellation can throw
 * after deleting its row. Creating a fresh replacement first means neither
 * failure mode leaves a previously healthy reminder dark. An ambiguous retire
 * keeps the replacement and reports the duplicate for operator visibility.
 */
export async function writeConversationalSchedule(
	input: {
		spec: ConversationalScheduleSpec;
		payload: CronFirePayload;
		supersededIds: readonly string[];
	},
	writer: ConversationalScheduleWriter,
): Promise<ConversationalScheduleWriteReceipt> {
	const created = await writer.create(input.spec, input.payload, {
		fresh: input.supersededIds.length > 0,
	});
	if (input.supersededIds.includes(created.id)) {
		throw new Error(
			`replacement reused superseded schedule id ${created.id}; prior schedule retained`,
		);
	}

	const retiredIds: string[] = [];
	const retirementErrors: string[] = [];
	for (const id of input.supersededIds) {
		try {
			if (await writer.cancel(id)) retiredIds.push(id);
			else retirementErrors.push(`${id}:cancellation was not confirmed`);
		} catch (error) {
			retirementErrors.push(
				`${id}:${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return { created, retiredIds, retirementErrors };
}
