import * as z from "zod";
import { JsonValueSchema } from "./common";
import { StoredMachineToolNameSchema } from "./machine-tool-names";
import {
	WorkstationAdapterSchema,
	WorkstationCapabilitySchema,
} from "./workstation-profile";

/**
 * An exported copy of a pilot organization's machine queue, workstation lease
 * payloads and connection lease epochs. It carries tool results, so only an
 * owner or admin may export or restore it.
 */
export const MachineStateSnapshotSchema = z.object({
	orgId: z.string().min(1),
	calls: z.array(
		z.object({
			id: z.string().min(1),
			machineName: z.string().min(1),
			tool: StoredMachineToolNameSchema,
			input: z.string(),
			requestedByType: z.enum(["user", "tedi"]),
			requestedById: z.string().min(1),
			status: z.enum(["pending", "claimed", "done", "failed", "expired"]),
			result: z.string().nullable(),
			error: z.string().nullable(),
			claimedByReporterId: z.string().nullable(),
			createdAt: z.string(),
			claimedAt: z.string().nullable(),
			finishedAt: z.string().nullable(),
			expiresAt: z.string(),
		}),
	),
	leasePayloadRevisions: z
		.array(
			z.object({
				leaseId: z.string().min(1),
				revision: z.uuid(),
				approvalIds: z.array(z.string()),
				artifactRefs: z.array(z.string()),
				capabilities: z.array(WorkstationCapabilitySchema),
				adapters: z.array(WorkstationAdapterSchema),
				metadata: z.record(z.string(), JsonValueSchema),
			}),
		)
		.optional(),
	leasePayloads: z.array(
		z.object({
			leaseId: z.string().min(1),
			workItemId: z.string().nullable(),
			attemptId: z.string().nullable(),
			status: z.string(),
			payload: z.string(),
			updatedAt: z.string(),
		}),
	),
	connectionLeases: z.array(
		z.object({
			machineName: z.string().min(1),
			epoch: z.number().int().nonnegative(),
			reporterId: z.string().min(1),
			openedAt: z.number().int().nonnegative(),
		}),
	),
});
export type MachineStateSnapshot = z.infer<typeof MachineStateSnapshotSchema>;

export const RestoreMachineStateInputSchema = z.object({
	/** Names this restore; sending it again changes nothing. */
	restoreId: z.string().min(1).max(100),
	snapshot: MachineStateSnapshotSchema,
});

export const RestoreMachineStateResultSchema = z.object({
	calls: z.number().int(),
	leasePayloads: z.number().int(),
	connectionLeases: z.number().int(),
	replayed: z.boolean(),
});
