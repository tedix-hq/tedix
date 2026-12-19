import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { buildSkillCatalogTools } from "@/components/skills-webmcp-tools-catalog";
import {
	loadDefaultSkillsWebMcpDeps,
	type ResolveSkillsWebMcpDeps,
	type SkillsWebMcpDeps,
} from "@/components/skills-webmcp-tools-deps";
import { buildSkillRunTools } from "@/components/skills-webmcp-tools-runs";

export function buildSkillsWebMcpTools(
	currentSkillId?: string,
	explicitDeps?: SkillsWebMcpDeps,
): WebMcpToolDef[] {
	const resolveDeps: ResolveSkillsWebMcpDeps = explicitDeps
		? () => Promise.resolve(explicitDeps)
		: loadDefaultSkillsWebMcpDeps;
	return [
		...buildSkillCatalogTools(resolveDeps, currentSkillId),
		...buildSkillRunTools(resolveDeps, currentSkillId),
	];
}
