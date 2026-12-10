import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import { expect, it } from "vite-plus/test";
import {
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";

it("preserves code examples in the draft when adding and removing a skill pill", () => {
	const example = "Explain this:\n\n~~~text\n/skill deploy-runbook\n~~~";
	const draft = insertSkillReference(`${example}\n/dep`, "deploy-runbook");
	expect(draft).toBe(`/skill deploy-runbook\n\n${example}`);
	expect(parseSkillReferences(draft)).toEqual(["deploy-runbook"]);
	expect(removeSkillReference(draft, "deploy-runbook")).toBe(example);
});
