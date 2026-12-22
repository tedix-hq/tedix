import { isAbsolute } from "node:path";
import { z } from "zod";

export const LEAD_CONFIG_FILE = "supervisor-lead.json";

const text = z.string().trim().min(1);
const executorSchema = z.object({
	executor: z.enum([
		"devin",
		"codex",
		"claude-code",
		"cursor",
		"antigravity",
		"opencode",
		"t3",
	]),
	session: text.regex(/^[a-zA-Z0-9_-]+$/),
});
export const leadConfigSchema = z.object({
	enabled: z.literal(true),
	intervalMinutes: z.number().finite().positive().default(20),
	workspace: text,
	organization: text,
	cwd: text.refine(isAbsolute, "cwd must be absolute"),
	playbook: text,
	status: text,
	executors: z.array(executorSchema).min(1),
});
export type LeadConfig = z.infer<typeof leadConfigSchema>;
type Executor = z.infer<typeof executorSchema>;
export type LeadRun = (
	config: LeadConfig,
	executor: Executor,
	prompt: string,
	onSpawn: (pid: number) => void,
	onExit?: (code: number | null) => void,
) => Promise<boolean>;
