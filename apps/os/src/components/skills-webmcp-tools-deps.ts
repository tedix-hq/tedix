import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type {
	SkillRun,
	SkillRunStatus,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import type { WebMcpToolExecuteOptions } from "@tedix/webmcp-core/model-context";

export interface SkillsWebMcpDeps {
	listSkills: (
		input: {
			limit?: number;
			domain?: string;
			tediId?: string;
			summary?: boolean;
		},
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ entries: SkillEntry[]; total: number }>;
	getSkill: (
		input: { id: string },
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ entry: SkillEntry | null }>;
	runWorkflow: (
		input: {
			skillId: string;
			tediId: string;
			reason: string;
			idempotencyKey: string;
			params?: Record<string, unknown>;
			confirmDestructive?: boolean;
		},
		options?: WebMcpToolExecuteOptions,
	) => Promise<{
		runId: string;
		workflowInstanceId: string;
		status: SkillRunStatus;
		workItemId: string | null;
		deduplicated: boolean;
	}>;
	runWorkflowStatus: (
		input: { runId: string },
		options?: WebMcpToolExecuteOptions,
	) => Promise<SkillRun>;
	listTedis: (
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ data: TediType[] }>;
	invalidateSkillRuns: () => void | Promise<unknown>;
	randomUuid: () => string;
}

export type ResolveSkillsWebMcpDeps = () => Promise<SkillsWebMcpDeps>;

export const executeArgs = (options?: WebMcpToolExecuteOptions) =>
	options?.signal ? ([options] as const) : ([] as const);

// Load the browser-only API and router graph at execution time so importing
// a host component also works in Node tests.
let defaultDepsPromise: Promise<SkillsWebMcpDeps> | null = null;
export function loadDefaultSkillsWebMcpDeps(): Promise<SkillsWebMcpDeps> {
	defaultDepsPromise ??= Promise.all([
		import("@/lib/api"),
		import("@/router"),
		import("@/lib/os-query-options"),
	])
		.then(([api, router, queryOptions]): SkillsWebMcpDeps => ({
			listSkills: (input, options) =>
				api.osApi.skills.listByOrg(input, ...executeArgs(options)),
			getSkill: (input, options) =>
				api.osApi.skills.get(input, ...executeArgs(options)),
			runWorkflow: (input, options) =>
				api.osApi.skills.runWorkflow(input, ...executeArgs(options)),
			runWorkflowStatus: (input, options) =>
				api.osApi.skills.runWorkflowStatus(input, ...executeArgs(options)),
			listTedis: (options) => api.osApi.tedis.list({}, ...executeArgs(options)),
			invalidateSkillRuns: () =>
				router.osQueryClient.invalidateQueries({
					queryKey: queryOptions.osQueryKeys.skillRuns(),
				}),
			randomUuid: () => crypto.randomUUID(),
		}))
		.catch((error: unknown) => {
			// A failed chunk load (e.g. a 404 after a deploy) must not stay cached.
			defaultDepsPromise = null;
			throw error;
		});
	return defaultDepsPromise;
}
