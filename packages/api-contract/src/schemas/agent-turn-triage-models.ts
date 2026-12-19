import * as z from "zod";
import { CLEF_FLASH_MODEL, CLEF_MODEL } from "../constants/model-ids";

export const AGENT_TURN_TRIAGE_MODELS = [CLEF_FLASH_MODEL, CLEF_MODEL] as const;
export const AgentTurnTriageModelSchema = z.enum(AGENT_TURN_TRIAGE_MODELS);
export type AgentTurnTriageModel = z.infer<typeof AgentTurnTriageModelSchema>;
