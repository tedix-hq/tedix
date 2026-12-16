import { implement } from "@orpc/server";
import { agentTurnTriageContract } from "@tedix/api-contract/contracts/agent-turn-triage";
import type { BaseContext } from "../orpc";

export const os = implement(agentTurnTriageContract).$context<BaseContext>();
