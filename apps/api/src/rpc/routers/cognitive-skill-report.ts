import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { authedSkills } from "./cognitive-shared";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";

export const skillsListReportRecipients = authedSkills.listReportRecipients
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ context, input }) => {
		await requireOwnerAdminWorkItemAuthor(
			context,
			context.organizationId,
			"Choosing report recipients",
		);
		const { listSkillReportRecipients } =
			await import("../../services/skill-report-delivery");
		return {
			items: await listSkillReportRecipients(context, {
				...input,
				organizationId: context.organizationId,
			}),
		};
	});

export const skillsSaveScheduledReport = authedSkills.saveScheduledReport
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ context, input }) => {
		if (
			context.authType !== "service-binding" ||
			!isServiceBinding(context.headers) ||
			!context.tediId ||
			context.serviceBindingPrincipal
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Scheduled reports are delivered by the internal skill runtime.",
			);
		const { saveScheduledSkillReport } =
			await import("../../services/skill-report-delivery");
		return saveScheduledSkillReport(context, input);
	});
