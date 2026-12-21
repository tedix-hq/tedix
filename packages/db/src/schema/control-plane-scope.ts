export const CONTROL_PLANE_SCOPE_VALUES = ["system", "organization"] as const;
export type ControlPlaneScope = (typeof CONTROL_PLANE_SCOPE_VALUES)[number];

export const CONTROL_PLANE_STATUS_VALUES = [
	"draft",
	"active",
	"archived",
] as const;
export type ControlPlaneStatus = (typeof CONTROL_PLANE_STATUS_VALUES)[number];
