/**
 * Analytics Zod Schemas
 * Validation schemas for analytics endpoints
 */

import * as z from "zod";

export const AnalyticsMetricsSchema = z.object({
	totalSessions: z.number(),
	sessionsChange: z.number().optional(),
	avgMessages: z.number(),
	avgMessagesChange: z.number().optional(),
	successRate: z.number(),
	successRateChange: z.number().optional(),
});

export type AnalyticsMetrics = z.infer<typeof AnalyticsMetricsSchema>;
