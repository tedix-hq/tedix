import { withAuthorization } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { authed, requireTediAccess } from "./events-policy";

export const emitAutomationEventRoute = authed.emitAutomationEvent
	.use(withAuthorization("tedis:update", "tedis:update"))
	.handler(async ({ context, input }) => {
		// The consumer builds a service-binding context from the message's
		// organizationId, so the org claim inside the event must be proven
		// here at emit time: the caller must have access to the target tedi,
		// and the event's org must be the tedi's actual org.
		const tedi = await requireTediAccess(context, input.event.tediId);
		if (tedi.organizationId !== input.event.organizationId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"event.organizationId does not match the target tedi's organization",
			);
		}
		const queue = context.env.AUTOMATION_EVENTS;
		if (!queue) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Automation queue binding is not configured",
			);
		}
		await queue.send(
			input.event,
			input.delaySeconds
				? {
						delaySeconds: input.delaySeconds,
					}
				: undefined,
		);
		return {
			queued: true,
			idempotencyKey: input.event.idempotencyKey,
		};
	});
