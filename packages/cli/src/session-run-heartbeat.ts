import type { LaneObservation } from "./lane-telemetry";

const LANE_HEARTBEAT_MS = 120_000;

export function createLaneRunHeartbeat(
	{
		admitted,
		heartbeatMs = LANE_HEARTBEAT_MS,
	}: {
		admitted?: boolean;
		heartbeatMs?: number;
	},
	report: (sessionKey: string, telemetry: LaneObservation) => Promise<unknown>,
	sessionKey: string,
) {
	let heartbeat: Promise<unknown> | undefined;
	return {
		pending: () => heartbeat,
		start: (getTelemetry: () => LaneObservation) => {
			// Admitted Attempts renew their lease separately. Only
			// unadmitted runs send this owner-side status report.
			if (admitted) return;
			return setInterval(() => {
				if (heartbeat) return;
				heartbeat = report(sessionKey, {
					...getTelemetry(),
					heartbeatAt: new Date().toISOString(),
				})
					.catch((error) =>
						process.stderr.write(`Lane heartbeat: ${String(error)}\n`),
					)
					.finally(() => {
						heartbeat = undefined;
					});
			}, heartbeatMs);
		},
	};
}
