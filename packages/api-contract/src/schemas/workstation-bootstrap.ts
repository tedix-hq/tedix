import * as z from "zod";

export const WORKSTATION_INSTALL_STATUS_VALUES = [
	"blocked",
	"canceled",
	"completed",
	"failed",
	"missing",
	"not_required",
	"ready",
	"running",
	"stuck",
	"timed_out",
	"unknown",
] as const;
export const WorkstationInstallStatusSchema = z.enum(
	WORKSTATION_INSTALL_STATUS_VALUES,
);
export type WorkstationInstallStatus = z.infer<
	typeof WorkstationInstallStatusSchema
>;

export const WorkstationPackageManagerSchema = z.enum([
	"bun",
	"npm",
	"pnpm",
	"unknown",
	"yarn",
]);
export type WorkstationPackageManager = z.infer<
	typeof WorkstationPackageManagerSchema
>;

export const WorkstationBootstrapReadinessSchema = z.object({
	toolsReady: z.boolean(),
	secretsReady: z.boolean(),
	repoReady: z.boolean(),
	depsReady: z.boolean(),
	environmentReady: z.boolean(),
	installStatus: WorkstationInstallStatusSchema,
	installProcessId: z.string().min(1),
	lockfileHash: z.string().nullable(),
	packageManager: WorkstationPackageManagerSchema.nullable(),
	lastInstallExitCode: z.number().int().nullable(),
	lastInstallArtifactRef: z.string().nullable(),
	lastBootstrapError: z.string().nullable(),
	nextAction: z.string().nullable(),
	nextCommand: z.string().nullable(),
	dimensions: z.object({
		toolsReady: z.boolean(),
		secretsReady: z.boolean(),
		repoReady: z.boolean(),
		depsReady: z.boolean(),
	}),
});
export type WorkstationBootstrapReadiness = z.infer<
	typeof WorkstationBootstrapReadinessSchema
>;
