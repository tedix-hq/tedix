import { cognitiveRouter } from "@tedix/api-contract/contracts/cognitive";
import { skillAuthoringProcedures } from "@tedix/api-contract/contracts/cognitive-skills-authoring";
import { skillCatalogProcedures } from "@tedix/api-contract/contracts/cognitive-skills-catalog";
import { skillCatalogAuditProcedures } from "@tedix/api-contract/contracts/cognitive-skills-catalog-audits";
import { createSkillWorkflowProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows";
import { createSkillDraftProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows-drafts-and-certification";
import { createSkillMoveProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows-moves-and-connections";
import { createSkillWorkshopProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workshop";

export const skillsContract = cognitiveRouter("skills").router({
	...skillCatalogProcedures,
	...createSkillMoveProcedures(),
	...skillCatalogAuditProcedures,
	...skillAuthoringProcedures,
	...createSkillDraftProcedures(),
	...createSkillWorkshopProcedures(),
	...createSkillWorkflowProcedures(),
});
