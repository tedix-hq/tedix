import { WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION } from "./event-shape";
import { workstationHealth } from "./health";
import type { TediRuntimeEnv } from "./workstation-sandbox";

export { WorkstationOutbound } from "./workstation-outbound";
export { TediWorkstationRuntimeSandbox } from "./workstation-sandbox";

export default {
	fetch(request: Request, env: TediRuntimeEnv): Response {
		const url = new URL(request.url);
		// authz: public — liveness + deployed-sha probe; serves no tenant data.
		if (url.pathname === "/health") {
			return Response.json(
				workstationHealth(env, WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION),
			);
		}

		return Response.json({
			eventShapeVersion: WORKSTATION_RUNTIME_EVENT_SHAPE_VERSION,
			status: "ok",
			service: "tedi-workstation-runtime",
		});
	},
};
