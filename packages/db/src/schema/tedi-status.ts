export const TEDI_STATUS_VALUES = [
	"active",
	"paused",
	"error",
	"provisioning",
] as const;
export type TediStatus = (typeof TEDI_STATUS_VALUES)[number];

export const RUNTIME_STATE_VALUES = ["active", "standby", "archived"] as const;
export type RuntimeState = (typeof RUNTIME_STATE_VALUES)[number];

export const TEDI_BILLING_STATE_VALUES = ["cold", "warm", "active"] as const;
export type TediBillingState = (typeof TEDI_BILLING_STATE_VALUES)[number];

export const RUNTIME_STATUS_VALUES = [
	"running",
	"sleeping",
	"starting",
	"error",
	"unknown",
] as const;
export type RuntimeStatus = (typeof RUNTIME_STATUS_VALUES)[number];

export const BODY_GENERATION_STATUS_VALUES = [
	"armed",
	"starting",
	"ready",
	"failed",
	"terminated",
	"expired",
] as const;
export type BodyGenerationStatus =
	(typeof BODY_GENERATION_STATUS_VALUES)[number];

// Body-model vocabulary. The product model is one Agent runtime plus additive
// Sandbox workstation leases, not peer runtime bodies.
export const BODY_KIND_VALUES = ["agent", "workstation"] as const;
export type BodyKind = (typeof BODY_KIND_VALUES)[number];

export const MCP_CAPABILITY_PROFILE_VALUES = [
	"standard",
	"content_admin",
	"org_admin",
	"platform_admin",
] as const;
export type McpCapabilityProfile =
	(typeof MCP_CAPABILITY_PROFILE_VALUES)[number];
