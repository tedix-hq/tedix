import type { SearchSchemaInput } from "@tanstack/react-router";
import * as z from "zod/mini";

/** Filters of the machine tool-call list, kept in the page address. */
export const machineCallsSearchSchema = z.object({
	/** Only calls this tedi made; empty shows every caller. */
	caller: z.catch(z.string().check(z.maxLength(120)), ""),
	/** "writes" shows only tools that change a workspace or run a command. */
	kind: z.catch(z.enum(["all", "writes"]), "all"),
});

export type MachineCallsSearch = z.infer<typeof machineCallsSearchSchema>;

export function validateMachineCallsSearch(
	search: { caller?: string; kind?: string } & SearchSchemaInput,
): MachineCallsSearch {
	return machineCallsSearchSchema.parse(search);
}
