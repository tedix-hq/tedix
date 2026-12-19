import * as z from "zod";

export const PortfolioBucketSchema = z.object({
	key: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.regex(/^[a-z0-9][a-z0-9_-]*$/),
	label: z.string().trim().min(1).max(100),
	description: z.string().trim().max(500).optional(),
});
export type PortfolioBucket = z.infer<typeof PortfolioBucketSchema>;

export const PortfolioBucketsSchema = z
	.array(PortfolioBucketSchema)
	.max(50)
	.refine(
		(buckets) =>
			new Set(buckets.map((bucket) => bucket.key)).size === buckets.length,
		"Each section needs a unique key",
	);
