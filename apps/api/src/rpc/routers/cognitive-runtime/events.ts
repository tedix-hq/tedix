import { AUTHZ, withRunFiguresWithheld } from "../../orpc-authorization";
import { listRuntimeEvents, recordRuntimeEvent } from "./event-operations";
import { authed } from "./events-policy";

export const listEventsRoute = authed.listEvents
	.use(AUTHZ.tedisRead)
	.use(withRunFiguresWithheld)
	.handler(listRuntimeEvents);

export const recordEventRoute = authed.recordEvent
	.use(AUTHZ.tedisWrite)
	.handler(recordRuntimeEvent);
