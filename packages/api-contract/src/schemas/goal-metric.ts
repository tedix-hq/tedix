import * as z from "zod";

const Value = z
	.number()
	.min(-Number.MAX_SAFE_INTEGER)
	.max(Number.MAX_SAFE_INTEGER);
const DateOnly = z.iso.date();
const Source = z
	.url({ protocol: /^https$/ })
	.max(2000)
	.refine((value) => {
		if (!URL.canParse(value)) return false;
		const url = new URL(value);
		return !url.username && !url.password;
	}, "Use an HTTPS source link without credentials.");

export const GoalMetricPlanSchema = z
	.strictObject({
		baseline: Value,
		baselineDate: DateOnly,
		target: Value,
		targetDate: DateOnly,
		unit: z.string().trim().min(1).max(40),
		source: Source,
	})
	.refine(({ baselineDate, targetDate }) => targetDate > baselineDate, {
		path: ["targetDate"],
		message: "The target date must be after the baseline date.",
	});

export const GOAL_METRIC_READING_LIMIT = 260;

const ReadingInput = z.strictObject({ date: DateOnly, value: Value });

export const GoalMetricSchema = z.strictObject({
	revision: z.uuid(),
	plan: GoalMetricPlanSchema,
	readings: z
		.array(
			ReadingInput.extend({
				recordedAt: z.iso.datetime(),
				source: Source,
				origin: z.literal("manual"),
			}),
		)
		.max(GOAL_METRIC_READING_LIMIT),
});
export type GoalMetric = z.infer<typeof GoalMetricSchema>;

export const GoalMetricChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("setPlan"),
		expectedRevision: z.uuid().nullable(),
		plan: GoalMetricPlanSchema,
	}),
	z.strictObject({
		action: z.literal("recordManualReading"),
		expectedRevision: z.uuid(),
		reading: ReadingInput,
	}),
]);
export type GoalMetricChange = z.infer<typeof GoalMetricChangeSchema>;
