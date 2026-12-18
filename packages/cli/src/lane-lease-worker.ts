import {
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { serveLeaseWatches } from "./lane-lease-server";
import { createLeaseWatch } from "./lane-leases";
import { latestLeaseAttempt } from "./lane-dispatch-calls";

export function runLaneLeaseWorker(scope: string[]) {
	serveLeaseWatches(
		createLeaseWatch(createLaneHeartbeat(scope), latestLeaseAttempt(scope)),
		{
			sendSteps: createLaneStepSender(scope),
			reportInspection: createLaneInspectionReporter(scope),
		},
	);
}
