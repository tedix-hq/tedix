import * as z from "zod";

/** Determines which secrets table a binding references. */
export const SECRET_SCOPES = ["app", "organization"] as const;
export const SecretScopeSchema = z.enum(SECRET_SCOPES);
export type SecretScope = z.infer<typeof SecretScopeSchema>;

/** A required or optional secret binding with metadata for the UI. */
export interface BindingSlot {
	/** Secret name in app_secrets table (e.g., "SHOPIFY_TOKEN") */
	secretName: string;

	/** Human-readable label for UI (e.g., "Shopify Token") */
	label: string;

	/** Description/help text for UI */
	description: string;

	/** Whether this binding is required for the adapter to function */
	required: boolean;

	/** Config path this binding populates (e.g., "apiKey", "auth.token") */
	configKey: string;

	/** Validation pattern for secret value (optional) */
	pattern?: RegExp;

	/** Example value for documentation/hints */
	example?: string;

	/** Where to find this credential (help link) */
	docsUrl?: string;
}

export const BindingSlotSchema = z.object({
	secretName: z.string().min(1),
	label: z.string().min(1),
	description: z.string(),
	required: z.boolean(),
	configKey: z.string().min(1),
	example: z.string().optional(),
	docsUrl: z.url().optional(),
});
