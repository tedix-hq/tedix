import type { CompiledDirective } from "@tedix/context-core/compiler";
import type { HarnessLoopPolicy } from "@tedix/context-core/harness-version";
import type { BrainDigest } from "./brain/brain-digest-types";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import type { State } from "./runtime-state";
import type {
	TraceMemoryHit,
	TraceSkillHit,
	TraceToolStep,
} from "./trace-bundle-writer";

export interface RuntimeTraceHost {
	state: State;
	setState(state: State): void;
	peekPendingToolSteps(runId: string): TraceToolStep[];
	bufferToolStep(runId: string, step: TraceToolStep): void;
	ensureBrainDigestLoaded(): Promise<void>;
	brainDigest: BrainDigest | null;
	getMcpRuntime(skipInitialSync?: boolean): Promise<AgentMcpRuntime | null>;
	compiledDirectives: CompiledDirective[];
	env: Cloudflare.Env;
	auditLoopPolicy(): HarnessLoopPolicy;
	ensureActiveHarnessVersion(
		platform: HttpPlatformClient,
		tediId: string,
		orgId: string | undefined,
	): Promise<string | null>;
	getPendingTraceIds(runId: string): {
		rationaleRecordIds: string[];
		artifactIds: string[];
	};
	buildMemoryHitsForBundle(): Promise<TraceMemoryHit[]>;
	buildSkillHitsForBundle(): Promise<TraceSkillHit[]>;
	takePendingToolSteps(runId: string): TraceToolStep[];
	peekToolResultCount(runId: string): number;
	ensureIdentity(hints?: {
		slug?: string;
		tediId?: string;
		orgId?: string;
		authSubject?: string;
	}): Promise<void>;
	getPlatformClient(): Promise<HttpPlatformClient | null>;
	MAX_PENDING_TRACE_IDS: 50;
}
