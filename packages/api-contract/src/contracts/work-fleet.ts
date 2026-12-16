import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	TedixDeploymentSchema,
	WorkFleetControlTowerSchema,
} from "../schemas/work-fleet";

export const workFleetContract = oc
	.route({ tags: ["work-fleet"], prefix: "/work-fleet" })
	.errors(baseErrors)
	.router({
		getControlTower: oc
			.route({
				method: "GET",
				path: "/control-tower",
				summary: "Get Work fleet control tower",
				mcp: {
					tool: "get_work_fleet_control_tower",
					kind: "read",
					scope: "mcp:work.read",
				},
			})
			.input(z.strictObject({}))
			.output(WorkFleetControlTowerSchema),
		getDeployedRevisions: oc
			.route({
				method: "GET",
				path: "/deployed-revisions",
				summary: "Read the commit each production Worker serves",
				description:
					"Each surface's own version endpoint: api, os, mcp, the tedi edge and the tedi runtime. Compare a sha with main to see whether production is current; null means the surface did not answer.",
				mcp: {
					tool: "get_deployed_revisions",
					kind: "read",
					scope: "mcp:work.read",
				},
			})
			.input(z.strictObject({}))
			.output(TedixDeploymentSchema),
	});

export type WorkFleetContract = typeof workFleetContract;
