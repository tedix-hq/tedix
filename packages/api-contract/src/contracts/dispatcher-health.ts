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
import * as z from "zod";
import {
	ListRunnerThroughputInputSchema,
	ListRunnerThroughputResultSchema,
	ReportRunnerThroughputInputSchema,
} from "../schemas/runner-throughput";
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
		reportRunnerThroughput: oc
			.route({
				method: "POST",
				path: "/runner-throughput",
				summary: "Report hourly runner throughput snapshots for a machine",
			})
			.input(ReportRunnerThroughputInputSchema)
			.output(z.strictObject({ recorded: z.literal(true) })),
		listRunnerThroughput: oc
			.route({
				method: "GET",
				path: "/runner-throughput",
				summary: "List recent hourly runner throughput for a machine",
				description:
					"Read UTC hours with recorded runner activity or awake time. Awake seconds are an observed lower bound across the machine's lanes. Work types and routes count admissions. Skip and deferral counts show the five most frequent categories of each per hour.",
			})
			.input(ListRunnerThroughputInputSchema)
			.output(ListRunnerThroughputResultSchema),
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
