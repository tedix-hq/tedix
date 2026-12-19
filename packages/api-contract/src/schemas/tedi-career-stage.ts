import * as z from "zod";

export const TEDI_CAREER_STAGES = [
	"shadow",
	"apprentice",
	"operator",
	"specialist",
	"lead",
	"executive",
] as const;
export const TediCareerStageSchema = z.enum(TEDI_CAREER_STAGES);
export type TediCareerStage = z.infer<typeof TediCareerStageSchema>;
