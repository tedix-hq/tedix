import { buildSkillsWebMcpTools } from "@/components/skills-webmcp-tools";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";

export function useSkillsWebMcpTools(currentSkillId?: string): void {
	useWebMcpTools(
		currentSkillId ? `skills:${currentSkillId}` : "skills",
		() => buildSkillsWebMcpTools(currentSkillId),
		[currentSkillId ?? null],
	);
}
