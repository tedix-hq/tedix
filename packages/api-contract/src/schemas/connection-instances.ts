import * as z from "zod";
import { ConnectionAllowedResourcesSchema } from "./connection-credentials";

export const CreateConnectionInstanceInputSchema = z.object({
	appId: z.string().min(1),
	scope: z.enum(["tenant", "user"]).default("user"),
	label: z.string().trim().min(1).max(100),
	/** Pin the owner's current default login instead of adding a new one. */
	adoptDefault: z.boolean().optional(),
	allowedResources: ConnectionAllowedResourcesSchema.optional(),
});

export const CreateConnectionInstanceOutputSchema = z.object({
	id: z.uuid(),
	appId: z.string(),
	label: z.string(),
});

export const RenameConnectionInstanceInputSchema = z.object({
	id: z.uuid(),
	label: z.string().trim().min(1).max(100),
	scope: z.enum(["tenant", "user"]).default("user"),
});

export const SetConnectionAccessCheckInputSchema = z.object({
	id: z.uuid(),
	checkEachPersonsAccess: z.boolean().nullable(),
});

export const BindConnectionInstanceInputSchema = z.object({
	appId: z.uuid(),
	providerId: z.string().min(1),
	scope: z.enum(["tenant", "user"]).default("user"),
	connectionInstanceId: z.uuid(),
});
