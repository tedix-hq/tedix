import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import { workspacesContract } from "@tedix/api-contract/contracts/os-workspaces-workspaces";
import { workspacePreferencesContract } from "@tedix/api-contract/contracts/os-workspaces-preferences";
import { resourcesContract } from "@tedix/api-contract/contracts/os-workspaces-resources";
import {
	gadgetsContract,
	executionsContract,
} from "@tedix/api-contract/contracts/os-workspaces-gadgets";
import { outputsContract } from "@tedix/api-contract/contracts/os-workspaces-outputs";
import { blueprintsContract } from "@tedix/api-contract/contracts/os-workspaces-blueprints";
import { schedulesContract } from "@tedix/api-contract/contracts/os-workspaces-schedules";
import { workContract } from "@tedix/api-contract/contracts/os-workspaces-work";
import { conversationsContract } from "@tedix/api-contract/contracts/os-workspaces-conversations";
import { collaborationContract } from "@tedix/api-contract/contracts/os-workspaces-collaboration";
import { inspectionsContract } from "@tedix/api-contract/contracts/os-workspaces-inspections";
import { customerPagesContract } from "@tedix/api-contract/contracts/os-workspaces-customer-pages";

/**
 * Tedix OS workspace domain: workspaces contain gadgets, gadgets carry
 * immutable revisions and governed execution receipts, and blueprints template
 * whole workspaces. D1 tables `os_workspaces` / `os_gadgets` /
 * `os_gadget_revisions` / `os_gadget_executions` / `os_blueprints` /
 * `os_blueprint_revisions` are canonical.
 *
 * Internal + MCP projection only — no REST publication. All path ids are
 * UUIDs, never slugs. Revision writes are optimistic-concurrency guarded:
 * passing `expectedRevision` turns the write into a compare-and-swap, and a
 * lost swap surfaces as the typed `CONFLICT` error carrying the revision the
 * store actually holds.
 */
export const osWorkspacesContract = oc
	.route({ tags: ["os-workspaces"], prefix: "/os-workspaces" })
	.errors(baseErrors)
	.router({
		workspaces: workspacesContract,
		workspacePreferences: workspacePreferencesContract,
		resources: resourcesContract,
		schedules: schedulesContract,
		work: workContract,
		gadgets: gadgetsContract,
		conversations: conversationsContract,
		outputs: outputsContract,
		executions: executionsContract,
		collaboration: collaborationContract,
		blueprints: blueprintsContract,
		inspections: inspectionsContract,
		customerPages: customerPagesContract,
	});
