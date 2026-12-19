import * as z from "zod";

/** Shows stored millionths as the dollars or credits typed in the form. */
export const microsToAmount = (micros: number) => String(micros / 1_000_000);

/** Amounts are typed in dollars or credits and stored as millionths. */
const amountPattern = /^\d+(\.\d{1,6})?$/;
const toMicros = (value: string) => Math.round(Number(value) * 1_000_000);

export const budgetSchema = z
	.object({
		scopeType: z.enum(["organization", "project", "case", "work_item"]),
		scopeId: z.string().trim(),
		currency: z.enum(["USD", "credits"]),
		mode: z.enum(["alert", "stop"]),
		enabled: z.boolean(),
		limitUsd: z.string().trim(),
		reservationUsd: z.string().trim(),
	})
	.superRefine((value, ctx) => {
		if (value.scopeType !== "organization" && !value.scopeId)
			ctx.addIssue({
				code: "custom",
				message: "Choose what the budget applies to.",
				path: ["scopeId"],
			});
		const message =
			value.currency === "credits"
				? "Enter an amount in credits, like 500 or 12.5."
				: "Enter an amount in dollars, like 25 or 12.50.";
		if (!amountPattern.test(value.limitUsd))
			ctx.addIssue({ code: "custom", message, path: ["limitUsd"] });
		if (value.currency === "USD") {
			if (!amountPattern.test(value.reservationUsd))
				ctx.addIssue({ code: "custom", message, path: ["reservationUsd"] });
			else if (
				amountPattern.test(value.limitUsd) &&
				toMicros(value.reservationUsd) > toMicros(value.limitUsd)
			)
				ctx.addIssue({
					code: "custom",
					message: "The amount set aside cannot be more than the limit.",
					path: ["reservationUsd"],
				});
		}
	})
	.transform((value) => ({
		...value,
		limitMicros: toMicros(value.limitUsd),
		reservationMicros:
			value.currency === "credits" ? 0 : toMicros(value.reservationUsd),
	}));
