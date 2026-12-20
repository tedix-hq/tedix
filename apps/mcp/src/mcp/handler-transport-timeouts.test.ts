import { expect, it } from "vite-plus/test";
import { resolveInternalTransportTimeout } from "./handler-transport-timeouts";

it.each([
	"workItems/startAttempt",
	"workItems/settleAttempt",
	"workItems/heartbeatAttempt",
	"workItems/listComments",
])("gives %s more than the 15s default transport deadline", (endpoint) => {
	expect(resolveInternalTransportTimeout(endpoint, {})).toBeGreaterThan(15_000);
});
