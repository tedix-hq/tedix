import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

// Keep the deployed class and its stored checkpoints intact until decommissioned.
export class CheckpointDO extends DurableObject<Env> {}
