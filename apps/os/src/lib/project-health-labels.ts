import type { ProjectHealthSchema } from "@tedix/api-contract/contracts/projects";
import type * as z from "zod";

export const PROJECT_HEALTH_LABELS: Record<
	z.output<typeof ProjectHealthSchema>,
	string
> = {
	on_track: "On track",
	at_risk: "At risk",
	off_track: "Off track",
	paused: "Paused",
};
