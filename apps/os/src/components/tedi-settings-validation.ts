import * as z from "zod";

export const SECRET_PRESETS = [
	"GITHUB_PAT",
	"TELEGRAM_BOT_TOKEN",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
] as const;

export const identitySettingsSchema = z.object({
	displayName: z.string().trim().max(120),
	personality: z.string().trim().max(10_000),
	language: z.string().trim().min(1, "Enter a preferred language."),
	timezone: z.string().trim().min(1, "Enter a timezone."),
});

export const repositorySettingsSchema = z.object({
	repoUrl: z
		.string()
		.trim()
		.refine((value) => value.length === 0 || URL.canParse(value), {
			message: "Enter a valid repository URL.",
		}),
	repoBranch: z.string().trim().max(255),
});

function jsonDocument(label: string) {
	return z.string().superRefine((value, context) => {
		try {
			JSON.parse(value);
		} catch {
			context.addIssue({
				code: "custom",
				message: `${label} must be valid JSON.`,
			});
		}
	});
}

export const governanceSettingsSchema = z.object({
	learningPolicyJson: jsonDocument("Learning policy"),
	budgetsJson: jsonDocument("Budgets"),
	quietHoursJson: jsonDocument("Quiet hours"),
});

export const modelSettingsSchema = z.object({
	model: z.string().min(1, "Choose a model."),
});

export const secretSettingsSchema = z.object({
	name: z.enum(SECRET_PRESETS),
	value: z.string().min(1, "Enter a secret value."),
});

export const appAssignmentSchema = z.object({
	appId: z.string().uuid("Choose an app."),
	role: z.enum(["operator", "observer"]),
});
