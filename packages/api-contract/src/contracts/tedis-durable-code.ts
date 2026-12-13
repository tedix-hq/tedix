import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import {
	RunTediDurableCodeInputSchema,
	ListTediCodeExecutionsInputSchema,
	GetTediCodeExecutionInputSchema,
	RejectTediCodeExecutionInputSchema,
	RecoverTediCodeExecutionInputSchema,
	RecoverTediCodeExecutionOutputSchema,
	TediDurableCodeOutputSchema,
	ListTediCodeExecutionsOutputSchema,
	GetTediCodeExecutionOutputSchema,
	RejectTediCodeExecutionOutputSchema,
	RollbackTediCodeExecutionOutputSchema,
} from "../schemas/tedi-durable-code";

export function createTedisDurableCodeProcedures() {
	return {
		runTediDurableCode: oc
			.route({ method: "POST", summary: "Run durable code on a tedi" })
			.input(RunTediDurableCodeInputSchema)
			.output(TediDurableCodeOutputSchema),
		listTediCodeExecutions: oc
			.route({
				method: "GET",
				summary: "List a tedi's durable code executions",
			})
			.input(ListTediCodeExecutionsInputSchema)
			.output(ListTediCodeExecutionsOutputSchema),
		getTediCodeExecution: oc
			.route({ method: "GET", summary: "Read a tedi's durable code execution" })
			.input(GetTediCodeExecutionInputSchema)
			.output(GetTediCodeExecutionOutputSchema),
		approveTediCodeExecution: oc
			.route({
				method: "POST",
				summary: "Approve and resume a tedi's durable code execution",
			})
			.input(GetTediCodeExecutionInputSchema)
			.output(TediDurableCodeOutputSchema),
		rejectTediCodeExecution: oc
			.route({
				method: "POST",
				summary: "Reject a tedi's pending durable code action",
			})
			.input(RejectTediCodeExecutionInputSchema)
			.output(RejectTediCodeExecutionOutputSchema),
		rollbackTediCodeExecution: oc
			.route({
				method: "POST",
				summary: "Compensate a tedi's durable code execution",
			})
			.input(GetTediCodeExecutionInputSchema)
			.output(RollbackTediCodeExecutionOutputSchema),
		recoverTediCodeExecution: oc
			.route({
				method: "POST",
				summary: "Record an interrupted stale durable execution without replay",
			})
			.input(RecoverTediCodeExecutionInputSchema)
			.output(RecoverTediCodeExecutionOutputSchema),
	};
}
