import * as z from "zod";

export const ExecutionCapabilitySchema = z.enum([
	"repository_read",
	"repository_edit",
	"filesystem_transform",
	"dependency_install",
	"typecheck",
	"tests",
	"lint",
	"build",
	"git_network",
	"git_push",
	"process",
	"dev_server",
	"browser_session",
	"deploy",
	"notebook",
	"data",
	"live_verify",
]);
export type ExecutionCapability = z.infer<typeof ExecutionCapabilitySchema>;

export const ExecutionSurfaceSchema = z.enum([
	"native",
	"managed_job",
	"workstation",
]);
export type ExecutionSurface = z.infer<typeof ExecutionSurfaceSchema>;

export const ExecutionRequirementSchema = z.object({
	surface: ExecutionSurfaceSchema,
	requiredCapabilities: z.array(ExecutionCapabilitySchema),
	fallbackSurface: z.enum(["managed_job", "workstation"]).nullable(),
	prohibitedSurfaces: z.array(ExecutionSurfaceSchema),
	satisfiable: z.boolean(),
	reason: z.string(),
});
export type ExecutionRequirement = z.infer<typeof ExecutionRequirementSchema>;
