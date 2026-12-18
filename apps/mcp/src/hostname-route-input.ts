import type { requestPhaseTimings } from "./mcp/phase-timings";
import type { PoppyDoorTraffic } from "./poppy-door-traffic";
import type { RequestAuthState } from "./request-auth-stage";

export interface HostnameRouteInput {
	auth: RequestAuthState;
	url: URL;
	hostname: string;
	clientIp: string;
	isDev: boolean;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	phaseTimings: ReturnType<typeof requestPhaseTimings>;
	traffic: { door?: PoppyDoorTraffic };
}
