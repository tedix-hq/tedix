import { laneChildEnv } from "./lane-child-env";
import {
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { createLeaseWatch, serveLeaseWatches } from "./lane-leases";
import { cli, latestLeaseAttempt } from "./lane-dispatch-calls";

export function runLaneLeaseWorker(scope: string[]) {
	serveLeaseWatches(
		createLeaseWatch(
			createLaneHeartbeat(scope),
			latestLeaseAttempt(scope, laneChildEnv(), cli),
		),
		{
			sendSteps: createLaneStepSender(scope),
			reportInspection: createLaneInspectionReporter(scope),
		},
	);
}
