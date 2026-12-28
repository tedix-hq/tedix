/**
 * Runtime projection snapshots and usage events reported by a tedi runtime.
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";

export const RuntimeDeviceObservationSchema = z.object({
	id: z.string(),
	displayName: z.string().nullable().optional(),
	channel: z.string().nullable().optional(),
	platform: z.string().nullable().optional(),
	status: z.enum(["pending", "paired", "revoked"]),
	observedAt: z.string().optional(),
});

export const RuntimeChannelStatusSchema = z.object({
	channel: z.string(),
	enabled: z.boolean().optional(),
	connected: z.boolean().optional(),
	status: z.string().optional(),
	probeStatus: z.enum(["probed", "config-fallback", "probe-failed"]).optional(),
	lastError: z.string().nullable().optional(),
	observedAt: z.string().optional(),
});

export const TediRuntimeSnapshotSchema = z.object({
	id: z.uuid(),
	tediId: z.uuid(),
	source: z.string(),
	runtimeStatus: z.string().nullable(),
	runtimeVersion: z.string().nullable(),
	channelStatus: z.record(z.string(), JsonValueSchema).nullable().optional(),
	deviceStatus: z.record(z.string(), JsonValueSchema).nullable().optional(),
	observedAt: z.string(),
	createdAt: z.string().nullable(),
});

export const TediUsageEventSchema = z.object({
	id: z.uuid(),
	tediId: z.uuid(),
	eventType: z.string(),
	startedAt: z.string(),
	endedAt: z.string().nullable(),
	durationMs: z.number().nullable(),
	units: z.number().nullable(),
	metadata: z.record(z.string(), JsonValueSchema).nullable().optional(),
	createdAt: z.string().nullable(),
});

export const IngestRuntimeProjectionInputSchema = z.object({
	tediId: z.uuid(),
	source: z.string().default("runtime"),
	runtimeStatus: z.string().optional(),
	runtimeVersion: z.string().nullable().optional(),
	channelStatus: z.array(RuntimeChannelStatusSchema).optional(),
	devices: z.array(RuntimeDeviceObservationSchema).optional(),
	observedAt: z.string().optional(),
	usageEvents: z
		.array(
			z.object({
				eventType: z.string(),
				startedAt: z.string(),
				endedAt: z.string().optional(),
				durationMs: z.number().optional(),
				units: z.number().optional(),
				metadata: z.record(z.string(), JsonValueSchema).optional(),
			}),
		)
		.optional(),
});

export const TediRuntimeProjectionResponseSchema = z.object({
	snapshot: TediRuntimeSnapshotSchema.nullable(),
	usageEvents: z.array(TediUsageEventSchema),
});

export const TediIngestProjectionResponseSchema = z.object({
	ok: z.boolean(),
	snapshotId: z.uuid(),
	usageEventCount: z.number(),
});
