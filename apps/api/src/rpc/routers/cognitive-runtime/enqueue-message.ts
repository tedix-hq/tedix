import { AUTHZ } from "../../orpc-authorization";
import {
	dispatchEnqueueMessage,
	validateEnqueueMessage,
} from "./enqueue-message-dispatch";
import { authed } from "./events-policy";

export const enqueueMessageRoute = authed.enqueueMessage
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const target = await validateEnqueueMessage(context, input);
		return dispatchEnqueueMessage(context, input, target);
	});
