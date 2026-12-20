import * as z from "zod";

export const resourceReferenceSchema = z
	.object({
		providerKey: z.string().min(1, "Choose a connected app."),
		resourceType: z.string().trim().min(1, "Enter a resource type."),
		providerResourceId: z
			.string()
			.trim()
			.min(1, "Enter the ID from the connected app."),
		driveAccess: z.enum(["read", "write"]).default("read"),
		githubFullName: z.string().trim(),
		githubInstallationId: z.string().trim(),
		name: z.string().trim().min(1, "Enter a name."),
	})
	.superRefine((value, context) => {
		if (
			!value.providerKey.startsWith("github:") ||
			value.resourceType !== "repository"
		)
			return;
		if (
			value.githubFullName &&
			!/^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/.test(value.githubFullName)
		)
			context.addIssue({
				code: "custom",
				path: ["githubFullName"],
				message: "Use owner/repository.",
			});
		if (
			value.githubInstallationId &&
			!/^[1-9]\d*$/.test(value.githubInstallationId)
		)
			context.addIssue({
				code: "custom",
				path: ["githubInstallationId"],
				message: "Enter a positive installation ID.",
			});
		if (Boolean(value.githubFullName) !== Boolean(value.githubInstallationId))
			context.addIssue({
				code: "custom",
				path: ["githubInstallationId"],
				message:
					"Add both the repository name and installation ID, or leave both empty.",
			});
	});
