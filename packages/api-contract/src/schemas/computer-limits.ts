import * as z from "zod";

const gigabytes = z.number().positive().max(100_000);
const count = z.number().int().positive().max(100_000);
const days = z.number().positive().max(3_650);

/**
 * When a connected computer holds new Work and when it cleans up. A value
 * left out uses the default. Work that already runs is never stopped by these.
 */
export const ComputerLimitsSchema = z
	.strictObject({
		minFreeDiskGB: gigabytes
			.optional()
			.describe("New Work waits below this much free disk. Default 100."),
		checkoutRoomGB: z
			.number()
			.nonnegative()
			.max(1_000)
			.optional()
			.describe(
				"Disk kept free above that for each checkout being prepared. Default 4.3.",
			),
		minFreeMemoryGiB: gigabytes
			.optional()
			.describe("New Work waits below this much free memory. Default 5."),
		maxRuns: count
			.optional()
			.describe("Most runs at once on one computer. Default 10."),
		cleanup: z
			.strictObject({
				startBelowGB: gigabytes
					.optional()
					.describe("Free disk below which cleanup starts. Default 100."),
				stopAboveGB: gigabytes
					.optional()
					.describe("Free disk at which cleanup stops. Default 134."),
				spareDependenciesGB: z
					.number()
					.nonnegative()
					.max(10_000)
					.optional()
					.describe("Installed packages kept for later runs. Default 21.5."),
				dropSparesBelowGB: gigabytes
					.optional()
					.describe(
						"Free disk below which those packages are removed too. Default 100.",
					),
				maxItemsPerPass: count.optional(),
				compactAfterHours: z.number().positive().max(87_600).optional(),
				expireAfterDays: days.optional(),
				idleDays: days.optional(),
				restoreKeepDays: days.optional(),
				archiveDays: days.optional(),
				logMaxMB: z.number().positive().max(10_000).optional(),
				logKeepFiles: count.optional(),
			})
			.refine(
				({ startBelowGB, stopAboveGB }) =>
					(startBelowGB ?? 0) <= (stopAboveGB ?? Number.POSITIVE_INFINITY),
				"Cleanup must stop at or above the free space it starts at",
			)
			.optional(),
	})
	.describe("When connected computers hold new Work and clean up disk space");
export type ComputerLimits = z.infer<typeof ComputerLimitsSchema>;

/** What a computer uses for every value the organization has not set. */
export const DEFAULT_COMPUTER_LIMITS = {
	minFreeDiskGB: 100,
	checkoutRoomGB: 4.3,
	minFreeMemoryGiB: 5,
	maxRuns: 10,
	cleanup: {
		startBelowGB: 100,
		stopAboveGB: 134,
		spareDependenciesGB: 21.5,
		dropSparesBelowGB: 100,
		maxItemsPerPass: 64,
		compactAfterHours: 1,
		expireAfterDays: 14,
		idleDays: 14,
		restoreKeepDays: 14,
		archiveDays: 7,
		logMaxMB: 10,
		logKeepFiles: 10,
	},
} as const satisfies ComputerLimits;
