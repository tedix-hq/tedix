import { z } from "zod";

/** One week of recorded credit use and what the runs behind it produced. */
export const WeeklyUsageInputSchema = z.object({
	week: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "Give a date as YYYY-MM-DD")
		.optional()
		.describe(
			"Any UTC date in the week, which runs Monday to Sunday. Omit for last week.",
		),
});
export type WeeklyUsageInput = z.infer<typeof WeeklyUsageInputSchema>;

const CountSchema = z.number().int().nonnegative();
const ResultCountsSchema = z.object({
	tasks: CountSchema,
	files: CountSchema,
	messages: CountSchema,
});

const WeeklyUsageRowSchema = ResultCountsSchema.extend({
	/** Null for the line that holds use no person, tedi or project is recorded for. */
	id: z.string().nullable(),
	name: z.string().nullable(),
	credits: CountSchema,
});
export type WeeklyUsageRow = z.infer<typeof WeeklyUsageRowSchema>;

export const WeeklyUsageRunStatusSchema = z.enum([
	"succeeded",
	"failed",
	"stopped",
	"running",
	"unknown",
]);
export type WeeklyUsageRunStatus = z.infer<typeof WeeklyUsageRunStatusSchema>;

const WeeklyUsageRunSchema = z.object({
	runId: z.string(),
	kind: z.enum(["work", "chat", "home", "skill", "tedi", "other"]),
	/** A Work Item or project title; chat text is never included. */
	title: z.string().nullable(),
	href: z.string().nullable(),
	person: z.string().nullable(),
	tedi: z.string().nullable(),
	status: WeeklyUsageRunStatusSchema,
	credits: CountSchema,
});
export type WeeklyUsageRun = z.infer<typeof WeeklyUsageRunSchema>;

const WeeklyUsageResultSchema = z.object({
	id: z.string(),
	title: z.string(),
	href: z.string(),
});

export const WeeklyUsageSchema = z.object({
	/** Monday of the week, UTC. */
	week: z.string(),
	from: z.string(),
	to: z.string(),
	/** "own" holds only the caller's use: they have no billing access. */
	scope: z.enum(["organization", "own"]),
	/** False when nothing was recorded, which is not the same as zero use. */
	recorded: z.boolean(),
	totalCredits: CountSchema,
	totals: ResultCountsSchema,
	people: z.array(WeeklyUsageRowSchema),
	tedis: z.array(WeeklyUsageRowSchema),
	projects: z.array(WeeklyUsageRowSchema),
	topRuns: z.array(WeeklyUsageRunSchema).max(3),
	/** Every run that failed or was stopped, most expensive first. */
	unsuccessful: z.object({
		count: CountSchema,
		credits: CountSchema,
		runs: z.array(WeeklyUsageRunSchema),
	}),
	/** Runs whose outcome is not recorded anywhere we can read. */
	unknownRuns: CountSchema,
	tasks: z.array(WeeklyUsageResultSchema),
	files: z.array(WeeklyUsageResultSchema),
});
export type WeeklyUsage = z.infer<typeof WeeklyUsageSchema>;
