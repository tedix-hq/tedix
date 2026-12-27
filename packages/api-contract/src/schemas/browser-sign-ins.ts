import * as z from "zod";

/** A site sign-in the caller kept from the cloud browser. Never its cookies. */
export const BrowserSignInSchema = z
	.object({
		id: z.uuid(),
		site: z.string(),
		keptAt: z.string(),
		expiresAt: z.string(),
		lastUsedAt: z.string().nullable(),
		lastUsedTediName: z.string().nullable(),
		/** The tedis the caller lets open this site signed in. */
		tedis: z.array(z.object({ id: z.string(), name: z.string() })),
	})
	.strict();
export type BrowserSignIn = z.infer<typeof BrowserSignInSchema>;
