import * as z from "zod";

export const KERNEL_TRACES_ENTRY = "tedix:app/kernel-traces";
export const DEFAULT_KERNEL_TRACE_LIMIT = 20;
export const MAX_SIZED_KERNEL_TRACES = 25;

export function canViewKernelTraces(role: string | null | undefined): boolean {
	return role === "admin" || role === "owner";
}

export const KernelTracesConfigSchema = z.strictObject({
	version: z.literal(1),
	limit: z.number().int().min(1).max(MAX_SIZED_KERNEL_TRACES).optional(),
});
