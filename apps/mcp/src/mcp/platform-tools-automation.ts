import {
	WORKFLOW_DEFINITIONS_WIDGET,
	WORKFLOW_HEALTH_WIDGET,
} from "@tedix/api-contract/contracts/workflows";

import { TEDI_EMAIL_ADDRESS_REQUESTS_LAYOUT } from "./platform-widgets-email";
import {
	WORKFLOW_STATUS_LAYOUT,
	WORKFLOW_RUNS_LAYOUT,
} from "./platform-widgets-workflows";

export const AUTOMATION_TOOLS = [
	// Tedi workforce lifecycle and app access.
	{ toolId: "list_tedis", endpoint: "tedis/list", kind: "read" },
	{
		toolId: "list_tedi_schedules",
		endpoint: "tedis/listSchedules",
		kind: "read",
	},
	{
		toolId: "create_tedi_event_trigger",
		endpoint: "tedis/createEventTrigger",
		kind: "write",
	},
	{ toolId: "get_tedi", endpoint: "tedis/get", kind: "read" },
	{
		toolId: "list_tedi_session_states",
		endpoint: "tedis/listSessionStates",
		kind: "read",
	},
	{ toolId: "create_tedi", endpoint: "tedis/create", kind: "write" },
	{ toolId: "update_tedi", endpoint: "tedis/update", kind: "write" },
	{
		toolId: "get_tedi_runtime_status",
		endpoint: "tedis/getStatus",
		kind: "read",
	},
	{
		toolId: "wake_tedi",
		endpoint: "tedis/wake",
		kind: "write",
	},
	{
		toolId: "sync_tedi_config",
		endpoint: "tedis/syncConfig",
		kind: "write",
	},
	{
		toolId: "repair_tedi_identity",
		endpoint: "tedis/repair",
		kind: "write",
	},
	{
		toolId: "decommission_tedi",
		endpoint: "tedis/decommission",
		kind: "destructive",
		description:
			"Platform-admin staged teardown of a tedi. Default (safe, reversible) decommissions: sets status=paused + runtime_state=archived and stops the tedi's Durable Object's armed maintenance schedules (dequeue cancelSchedules). Pass hardPurge=true with confirmSlug matching the tedi slug to ALSO irreversibly delete the D1 tedi row (cascading tedi_secrets, runtime events, sessions), the Descope identity, FGA grants, and the AIH MCP server. Returns residualManualSteps for sub-cleanups with no programmatic path (R2 storage, artifacts repo) with the scope each requires. platform:admin / trusted-service-binding only.",
	},
	{
		toolId: "list_tedi_app_assignments",
		endpoint: "tediAppAssignments/listByTedi",
		kind: "read",
	},
	{
		toolId: "assign_tedi_to_app",
		endpoint: "tediAppAssignments/create",
		kind: "write",
	},
	{
		toolId: "preview_managed_tedi_app_assignments",
		endpoint: "tediAppAssignments/previewManagedByTedi",
		kind: "read",
	},
	{
		toolId: "reconcile_managed_tedi_app_assignments",
		endpoint: "tediAppAssignments/reconcileManagedByTedi",
		kind: "write",
	},
	{
		toolId: "validate_tedi_mcp_access",
		endpoint: "tediAppAssignments/validateMcpAccess",
		kind: "read",
		description:
			"Read-only validation of a tedi's MCP app access. Checks assignment role, expected AIH scopes, actual Descope AIH client scopes, and tedi credential-secret presence without repair.",
	},
	{
		toolId: "validate_tedi_mcp_access_batch",
		endpoint: "tediAppAssignments/validateMcpAccessBatch",
		kind: "read",
		description:
			"Read-only fleet validation for tedi MCP app assignments. Checks every matching assignment and reports AIH scope or credential-secret drift without repair.",
	},
	{
		toolId: "repair_tedi_mcp_access_batch",
		endpoint: "tediAppAssignments/repairMcpAccessBatch",
		kind: "write",
		description:
			"Validate matching tedi MCP app assignments, then repair Descope AIH clients and tedi credential secrets only for invalid rows.",
	},
	{
		toolId: "get_tedi_mcp_access_health",
		endpoint: "tediAppAssignments/mcpAccessHealth",
		kind: "read",
		description:
			"Compact read-only fleet health summary for tedi MCP app access. Returns invalid/skipped rows only so operators can see AIH drift without scanning every valid assignment.",
	},
	{
		toolId: "run_tedi_mcp_access_health_workflow",
		endpoint: "tediAppAssignments/runMcpAccessHealthWorkflow",
		kind: "write",
		description:
			"Start the durable tedi MCP access-health workflow for this organization. Use repairInvalid=true only when you want the workflow to repair invalid Descope AIH clients.",
	},

	{
		toolId: "list_automation_inventory",
		endpoint: "organizations/listAutomationInventory",
		kind: "read",
		description:
			"Platform-admin read-only automation counts by organization, with a bounded keyset page. No row contents. Follow nextCursor for the next page.",
	},

	// Embedded widget quota drift (platform operator, read-only).
	{
		toolId: "list_organization_widget_quotas",
		endpoint: "organizations/listWidgetQuotaStatus",
		kind: "read",
		description:
			"Platform operator view of which organizations set an embedded widget turn quota; null means that ceiling was never set.",
	},
	{
		toolId: "get_master_key_fingerprints",
		endpoint: "secrets/masterKeyFingerprints",
		kind: "read",
		description:
			"Platform operator check that every Worker holds the same SECRETS_MASTER_KEY: a non-reversible fingerprint per rotation-window key per Worker, and whether the fleet agrees on the encrypting key. Never returns key material.",
	},

	// Tedi email provisioning.
	{
		toolId: "list_tedi_email_address_requests",
		endpoint: "tediEmail/listAddressRequests",
		kind: "read",
		widget: {
			layoutId: "tedi-email-address-requests",
			description: "Tedi email address provisioning queue.",
			layoutSpec: TEDI_EMAIL_ADDRESS_REQUESTS_LAYOUT,
		},
	},
	{
		toolId: "provision_tedi_email_address",
		endpoint: "tediEmail/provisionAddress",
		kind: "destructive",
	},

	// Async platform workflows and schema projection.
	{
		toolId: "list_workflow_definitions",
		endpoint: "workflows/listDefinitions",
		kind: "read",
		description:
			"List platform-owned static WorkflowEntrypoints and tenant-owned dynamic skill runs with their source, mutation, and operator contracts.",
		widget: WORKFLOW_DEFINITIONS_WIDGET,
	},
	{
		toolId: "list_workflow_definition_health",
		endpoint: "workflows/listDefinitionHealth",
		kind: "read",
		description:
			"Evaluate tenant-visible automation definitions against executable runtime surfaces and latest durable run evidence without treating missing history as failure.",
		widget: WORKFLOW_HEALTH_WIDGET,
	},
	{
		toolId: "get_workflow_status",
		endpoint: "workflows/getStatus",
		kind: "read",
		widget: {
			layoutId: "workflow-status",
			description: "Execution status details and timeline.",
			layoutSpec: WORKFLOW_STATUS_LAYOUT,
		},
	},
	{
		toolId: "list_workflow_runs",
		endpoint: "workflows/listRuns",
		kind: "read",
		widget: {
			layoutId: "workflow-runs",
			description: "Recent scheduled and operator-triggered execution records.",
			layoutSpec: WORKFLOW_RUNS_LAYOUT,
		},
	},
	{
		toolId: "preview_tool_schema_sync",
		endpoint: "toolSchemaSync/preview",
		kind: "read",
	},
	{
		toolId: "check_tool_schema_sync",
		endpoint: "toolSchemaSync/check",
		kind: "read",
	},
	{
		toolId: "run_tool_schema_sync",
		endpoint: "toolSchemaSync/run",
		kind: "write",
	},
] as const;
