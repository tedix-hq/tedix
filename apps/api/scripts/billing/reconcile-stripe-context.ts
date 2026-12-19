import type Stripe from "stripe";
import type { loadBillingCatalog } from "./stripe-catalog";

/** What every Stripe reconciler needs: the client, mode and shared catalog. */
export interface ReconcileContext {
	stripe: Stripe;
	apply: boolean;
	catalogConfig: ReturnType<typeof loadBillingCatalog>;
	managedMetadata: Record<string, string>;
	/** Audit mode records the lookup keys an apply would create. */
	missingPrices: string[];
}
