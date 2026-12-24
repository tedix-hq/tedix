import { withCoreStore } from "@tedix/db/core-store/scope";
import { migratedCoreDatabase } from "../../test/core-postgres";
import { Hono } from "hono";
import { expect, it } from "vite-plus/test";
import { getStripe } from "../lib/stripe";
import { handleStripeWebhook } from "./stripe";

it("persists and deduplicates a signed Stripe event", async () => {
	const pg = await migratedCoreDatabase();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: pg.url,
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		TEDIX_STRIPE_MODE: "test",
		STRIPE_TEST_SECRET_KEY: "sk_test_synthetic",
		STRIPE_TEST_WEBHOOK_SECRET: "whsec_synthetic",
		STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID: "bpc_synthetic",
	} as CloudflareEnv;
	const stripe = await getStripe(env.STRIPE_TEST_SECRET_KEY!);
	const body = JSON.stringify({
		id: "evt_core_store",
		type: "product.updated",
		created: Math.floor(Date.now() / 1000),
		data: { object: { id: "prod_synthetic" } },
	});
	const signature = stripe.webhooks.generateTestHeaderString({
		payload: body,
		secret: env.STRIPE_TEST_WEBHOOK_SECRET!,
	});
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	app.post("/webhook", (c) => handleStripeWebhook(c, "test"));
	const send = () =>
		withCoreStore(env, () =>
			app.request(
				"/webhook",
				{
					method: "POST",
					headers: { "stripe-signature": signature },
					body,
				},
				env,
			),
		);
	const first = await send();
	expect(first.status).toBe(200);
	expect(await first.json()).toEqual({ received: true });
	const replay = await send();
	expect(replay.status).toBe(200);
	expect(await replay.json()).toEqual({
		received: true,
		duplicate: true,
		status: "processed",
	});
});
