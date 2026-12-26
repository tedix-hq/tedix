import { DurableObject } from "cloudflare:workers";
import {
	type BillingReadPosition,
	type BillingReadSlice,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";

/** Opens the storage of an app that is not running, without the app's code. */
export class BillingReadCounter extends DurableObject {
	billingReadCounts(from?: BillingReadPosition): BillingReadSlice {
		return countBillingReads(this.ctx.storage, from);
	}
}
