import { z } from "zod";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { AppRuntimeArgumentsSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { DbQueryClient } from "@tedix/db/query-client";
import { listOrganizationConnectionInstances } from "@tedix/db/queries/connection-instances";
import {
	advanceConnectionPoll,
	enqueueConnectionDeliveries,
	getConnectionSubscription,
	listConnectionPollResults,
	listConnectionPolls,
	listDueConnectionDeliveries,
	updateConnectionDelivery,
	type ConnectionDelivery,
	type ConnectionSubscription,
} from "@tedix/db/queries/os-workspaces/connection-subscriptions";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
	settleOsAppCallExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsWorkspaceResourceCopy } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { appTriggerExecutionId, invokeAppTrigger } from "./os-app-triggers";

const MAX_ATTEMPTS = 3;
const DELIVERY_LEASE_MS = 5 * 60_000;
const pollResult = z.object({
	events: z
		.array(
			z.object({
				id: z.string().min(1).max(255),
				type: z.string().min(1).max(120),
				data: JsonValueSchema,
			}),
		)
		.max(25),
});
type Env = Pick<
	CloudflareEnv,
	"CORE_STORE" | "TEDI_SERVICE" | "ENVIRONMENT" | "SECRETS_MASTER_KEY"
>;

async function readSubscriptionTarget(
	db: DbQueryClient,
	subscription: ConnectionSubscription,
) {
	const gadget = await getOsGadget(db, subscription);
	if (gadget?.status !== "active" || !gadget.currentRevisionId) return;
	const scope = {
		organizationId: subscription.organizationId,
		workspaceId: gadget.workspaceId,
	};
	const [workspace, connection] = await Promise.all([
		getOsWorkspace(db, scope),
		getOsWorkspaceResourceCopy(db, {
			...scope,
			resourceId: subscription.connectionResourceId,
		}),
	]);
	if (
		workspace?.status !== "active" ||
		connection?.status !== "active" ||
		connection.connectionScope !== "tenant" ||
		!connection.slot ||
		connection.connectionInstanceId !== subscription.connectionInstanceId
	)
		return;
	const [instance] = await listOrganizationConnectionInstances(
		db,
		scope.organizationId,
		[
			{
				id: subscription.connectionInstanceId,
				providerId: connection.providerId,
			},
		],
	);
	if (!instance) return;
	return {
		gadget,
		workspace,
		revisionId: gadget.currentRevisionId,
		connectionSlot: connection.slot,
	};
}

async function ingestPollResults(
	env: Env,
	db: DbQueryClient,
	subscription: ConnectionSubscription,
	now: string,
) {
	let cursor = {
		completedAt: subscription.pollCursorAt,
		id: subscription.pollCursorId,
	};
	if (await readSubscriptionTarget(db, subscription)) {
		for (const run of await listConnectionPollResults(
			db,
			subscription,
			env.ENVIRONMENT,
		)) {
			if (!run.completedAt) continue;
			cursor = { completedAt: run.completedAt, id: run.id };
			const result = pollResult.safeParse(run.result);
			if (!result.success) continue;
			const deliveries = result.data.events
				.filter(
					(event) =>
						event.type === subscription.eventType &&
						AppRuntimeArgumentsSchema.safeParse([event]).success,
				)
				.map((event) => ({
					id: crypto.randomUUID(),
					subscriptionId: subscription.id,
					providerEventId: event.id,
					payload: JSON.stringify(event),
					nextAttemptAt: now,
				}));
			// Leave room under D1’s 100 bound parameters per statement.
			for (let offset = 0; offset < deliveries.length; offset += 10)
				await enqueueConnectionDeliveries(
					db,
					deliveries.slice(offset, offset + 10),
				);
		}
	}
	// A crash before advancing the cursor replays inserts against the unique event key.
	await advanceConnectionPoll(db, subscription, now, cursor);
}

async function runDelivery(
	env: Env,
	db: DbQueryClient,
	delivery: ConnectionDelivery,
	now: Date,
) {
	const subscription = await getConnectionSubscription(
		db,
		delivery.subscriptionId,
	);
	const target = subscription?.enabled
		? await readSubscriptionTarget(db, subscription)
		: undefined;
	if (!subscription || !target) {
		await updateConnectionDelivery(db, delivery, {
			attempts: delivery.attempts,
			nextAttemptAt: null,
		});
		return;
	}
	const { gadget, workspace, revisionId, connectionSlot } = target;
	const organizationId = subscription.organizationId;
	const attemptId = (attempt: number) =>
		appTriggerExecutionId(["connection", delivery.id, String(attempt)]);
	if (delivery.attempts > 0) {
		const executionId = await attemptId(delivery.attempts);
		const receiptScope = { organizationId, executionId };
		const previous = await getOsGadgetExecution(db, receiptScope);
		if (previous?.status === "completed") {
			await updateConnectionDelivery(db, delivery, {
				attempts: delivery.attempts,
				nextAttemptAt: null,
			});
			return;
		}
		if (previous?.status === "running")
			await settleOsAppCallExecution(db, {
				...receiptScope,
				status: "failed",
				error: "Connection delivery interrupted",
			});
	}
	if (delivery.attempts === MAX_ATTEMPTS) {
		const id = await appTriggerExecutionId(["connection-failure", delivery.id]);
		try {
			if (!(await getWorkItemById(db, id, organizationId)))
				await createWorkItem(db, {
					id,
					orgId: organizationId,
					title: "Connection event delivery failed",
					description: `The app could not handle a connection event after ${MAX_ATTEMPTS} attempts. See execution ${await attemptId(MAX_ATTEMPTS)} in the app’s Runs.`,
					createdAt: now.toISOString(),
					createdBy: { type: "system", id: "connection-delivery" },
					metadata: {
						workspaceId: workspace.id,
						gadgetId: gadget.id,
						deliveryId: delivery.id,
					},
				});
		} catch (error) {
			if (!(await getWorkItemById(db, id, organizationId))) throw error;
		}
		await updateConnectionDelivery(db, delivery, {
			attempts: delivery.attempts,
			nextAttemptAt: null,
		});
		return;
	}
	const revision = await getOsGadgetRevision(db, {
		organizationId,
		revisionId,
	});
	if (revision?.gadgetId !== gadget.id) {
		await updateConnectionDelivery(db, delivery, {
			attempts: delivery.attempts,
			nextAttemptAt: null,
		});
		return;
	}
	const attempts = delivery.attempts + 1;
	const claimed = await updateConnectionDelivery(db, delivery, {
		attempts,
		nextAttemptAt: new Date(now.getTime() + DELIVERY_LEASE_MS).toISOString(),
	});
	if (!claimed) return;
	const executionId = await attemptId(attempts);
	let succeeded = false;
	try {
		await invokeAppTrigger(
			env,
			db,
			{
				organizationId,
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				revisionId: revision.id,
				revisionCreatedAt: revision.createdAt,
				createdByKind: revision.createdByKind,
				createdById: revision.createdById,
			},
			{
				principal: { kind: "connection_event", id: delivery.id },
				method: "onEvent",
				connectionSlot,
				args: [JsonValueSchema.parse(JSON.parse(delivery.payload))],
				trigger: {
					id: subscription.id,
					kind: "connection",
					providerEventId: delivery.providerEventId,
				},
				executionId,
			},
		);
		succeeded = true;
	} catch (error) {
		// Revision loading or authorization can fail before the host call creates its receipt.
		const receiptScope = { organizationId, executionId };
		if (!(await getOsGadgetExecution(db, receiptScope)))
			await createOsGadgetExecution(db, {
				id: executionId,
				organizationId,
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				revisionId: revision.id,
				revision: revision.revision,
				status: "failed",
				error: "Connection delivery could not start",
				grantedCapabilities: "[]",
				policyDecision: JSON.stringify({
					allowed: false,
					reasons: ["connection.delivery.could_not_start"],
				}),
				createdByKind: "service",
				createdById: `app-trigger:${subscription.id}`,
				runtimeEnvironment: env.ENVIRONMENT,
				completedAt: now.toISOString(),
			});
		throw error;
	} finally {
		await updateConnectionDelivery(db, claimed, {
			attempts,
			nextAttemptAt: succeeded
				? null
				: new Date(now.getTime() + attempts * 60_000).toISOString(),
		});
	}
}

export async function dispatchConnectionEvents(env: Env, now: Date) {
	const db = coreQueryDb(env);
	const timestamp = now.toISOString();
	for (const subscription of await listConnectionPolls(db)) {
		try {
			await ingestPollResults(env, db, subscription, timestamp);
		} catch (error) {
			console.warn("connection.poll.ingest_failed", {
				subscriptionId: subscription.id,
				exception: safeExceptionTopology(error),
			});
		}
	}
	for (const delivery of await listDueConnectionDeliveries(db, timestamp)) {
		try {
			await runDelivery(env, db, delivery, now);
		} catch (error) {
			console.warn("connection.delivery.failed", {
				deliveryId: delivery.id,
				exception: safeExceptionTopology(error),
			});
		}
	}
}
