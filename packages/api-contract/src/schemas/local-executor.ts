import { LEGACY_T3_EXECUTOR } from "../utils/legacy-executor-name";
import * as z from "zod";

export const BuiltInLocalExecutorSchema = z.enum([
	"codex",
	"claude-code",
	"cursor",
	"antigravity",
	"opencode",
	"devin",
	"t3",
	"tedi",
]);

// Distinguish configured lanes from principals and reserved Work assignments.
export const ConfiguredLocalExecutorSchema = z
	.templateLiteral(["local-", z.string().regex(/[a-z0-9]+(?:-[a-z0-9]+)*/)])
	.refine((id) => id.length <= 64);

export const LocalExecutorSchema = z.union([
	BuiltInLocalExecutorSchema,
	z.literal(LEGACY_T3_EXECUTOR),
	ConfiguredLocalExecutorSchema,
]);
