import * as z from "zod";

export const customDomainSchema = z.object({
	hostname: z
		.string()
		.trim()
		.toLowerCase()
		.regex(
			/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
			"Enter a valid hostname.",
		),
});
