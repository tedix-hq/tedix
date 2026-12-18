import type { FlowContext } from "./flow-context";
import type { GatewayProjectionClient } from "./gateway-projection";

export interface SkillContext {
	client: GatewayProjectionClient & FlowContext["client"];
	color: FlowContext["color"];
	json: boolean;
	workspace: string;
	limit?: number;
	flow: FlowContext["flow"];
	saveDir?: string;
}
