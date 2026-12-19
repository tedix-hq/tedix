import * as z from "zod";

export const IdentifierSchema = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/);
export const EnvironmentNameSchema = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[A-Z][A-Z0-9_]*$/);
export const NonEmptyStringSchema = z.string().min(1).max(512);
export const RequirementSchema = z.enum(["required", "optional"]);
