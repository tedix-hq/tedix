/**
 * Worker entry. Other workers reach a workspace object through the
 * `InternalEntrypoint` service binding (RPC) or by forwarding an HTTP request
 * (WebSocket subscribe, MCP). The public fetch serves health and local demo seeding.
 */
import { env as workerEnv, waitUntil } from "cloudflare:workers";
import {
	installCoreChangeSink,
	relayCoreChanges,
} from "@tedix/db/core-store/work-change";

installCoreChangeSink((changes) =>
	relayCoreChanges(workerEnv.API_SERVICE, changes, waitUntil),
);

export { WorkspaceDO } from "./do";
export { WorkspaceSandboxRunner } from "./workspace-sandbox-runner";
export { TurnFacet } from "./workspace-turn-facet";
export { WorkspacePiFacet } from "./workspace-pi-facet";
export { WorkspaceBindingLoopback } from "./workspace-binding-loopback";
export { OrganizationLogStore } from "./organization-log";
export { OrganizationInteractionStore } from "./organization-interaction-store";
export { InternalEntrypoint } from "./internal-entrypoint";
export { WorkspaceOutputReadEntrypoint } from "./workspace-output-read-entrypoint";
export { default } from "./workspace-http";
