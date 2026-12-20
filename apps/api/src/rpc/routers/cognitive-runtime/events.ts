import { AUTHZ } from "../../orpc-authorization";
import { listRuntimeEvents, recordRuntimeEvent } from "./event-operations";
import { authed } from "./events-policy";

export const listEventsRoute = authed.listEvents
	.use(AUTHZ.tedisRead)
	.handler(listRuntimeEvents);

export const recordEventRoute = authed.recordEvent
	.use(AUTHZ.tedisWrite)
	.handler(recordRuntimeEvent);
