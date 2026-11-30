import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	DispatcherHealthReportSchema,
	ListDispatcherHealthResultSchema,
	ReportDispatcherHealthInputSchema,
} from "../schemas/dispatcher-health";
import {
	getRunnerPolicyResultSchema,
	listRunnerPolicyRevisionsInputSchema,
	listRunnerPolicyRevisionsResultSchema,
	runnerPolicyRevisionSchema,
	setRunnerPolicyInputSchema,
} from "../schemas/runner-policy";
import { RunnerRulesResultSchema } from "../schemas/runner-rules";

export const dispatcherHealthContract = oc
	.route({ tags: ["dispatcher-health"], prefix: "/dispatcher-health" })
	.errors(baseErrors)
	.router({
		report: oc
			.route({
				method: "POST",
				path: "/reports",
				summary: "Report current dispatcher lane health",
			})
			.input(ReportDispatcherHealthInputSchema)
			.output(DispatcherHealthReportSchema),
		list: oc
			.route({
				method: "GET",
				path: "/reports",
				summary: "List current dispatcher lane health",
			})
			.output(ListDispatcherHealthResultSchema),
		getRunnerPolicy: oc
			.route({
				method: "GET",
				path: "/runner-policy",
				summary: "Read the organization's current runner policy",
			})
			.output(getRunnerPolicyResultSchema),
		listRunnerPolicyRevisions: oc
			.route({
				method: "GET",
				path: "/runner-policy/revisions",
				summary: "List runner policy revisions with who changed them and when",
			})
			.input(listRunnerPolicyRevisionsInputSchema)
			.output(listRunnerPolicyRevisionsResultSchema),
		setRunnerPolicy: oc
			.route({
				method: "POST",
				path: "/runner-policy",
				summary: "Save a runner policy revision as an organization owner",
			})
			.input(setRunnerPolicyInputSchema)
			.output(runnerPolicyRevisionSchema),
		getRunnerRules: oc
			.route({
				method: "GET",
				path: "/rules",
				summary:
					"Read the runner rules every organization inherits from the installation",
			})
			.output(RunnerRulesResultSchema),
	});

export type DispatcherHealthContract = typeof dispatcherHealthContract;
