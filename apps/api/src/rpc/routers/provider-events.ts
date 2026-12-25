import { implement } from "@orpc/server";
import { providerEventsContract } from "@tedix/api-contract/contracts/provider-events";
import { listProviderEventSubscriptions } from "@tedix/db/queries/provider-events";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { requireOrgId } from "../org-scope";
import { queueReconciliation } from "../../services/provider-events/reconciliation";
import {
	loadSubscription,
	statusProjection,
} from "../../services/provider-events/subscription-status";
import {
	registerSubscription,
	disableSubscription,
} from "../../services/provider-events/subscriptions";
import {
	ensureEventSourceApp,
	followProviderEvent,
} from "../../services/provider-events/follow";
const authed = implement(providerEventsContract)
	.$context<BaseContext>()
	.use(withAuth);
export const providerEventsContractRouter = authed.router({
	register: authed.register
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(({ context, input }) =>
			registerSubscription(context, requireOrgId(context), input),
		),
	prepareSource: authed.prepareSource
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(async ({ context, input }) => ({
			appId: (await ensureEventSourceApp(context, input.providerId)).appId,
		})),
	follow: authed.follow
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(({ context, input }) => followProviderEvent(context, input)),
	list: authed.list
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(async ({ context }) =>
			(
				await listProviderEventSubscriptions(
					context.db,
					requireOrgId(context),
					{
						personalOwnerUserId:
							context.authType === "user" ? context.user?.sub : undefined,
					},
				)
			).map(statusProjection),
		),
	get: authed.get
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(async ({ context, input }) =>
			statusProjection(
				await loadSubscription(context, requireOrgId(context), input.id),
			),
		),
	disable: authed.disable
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(({ context, input }) =>
			disableSubscription(context, requireOrgId(context), input.id),
		),
	reconcile: authed.reconcile
		.use(withAuthorization("integrations:manage", "integrations:manage"))
		.handler(async ({ context, input }) => ({
			queued: await queueReconciliation(
				context,
				await loadSubscription(context, requireOrgId(context), input.id),
				`manual:${crypto.randomUUID()}`,
			),
		})),
});
