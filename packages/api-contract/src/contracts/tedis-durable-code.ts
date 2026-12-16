import "../utils/mcp-route-meta";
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
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.write",
					scopeTool: "run_tedi_durable_code",
				},
				method: "POST",
				summary: "Run durable code on a tedi",
			})
			.input(RunTediDurableCodeInputSchema)
			.output(TediDurableCodeOutputSchema),
		listTediCodeExecutions: oc
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.read",
					scopeTool: "list_tedi_code_executions",
				},
				method: "GET",
				summary: "List a tedi's durable code executions",
			})
			.input(ListTediCodeExecutionsInputSchema)
			.output(ListTediCodeExecutionsOutputSchema),
		getTediCodeExecution: oc
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.read",
					scopeTool: "get_tedi_code_execution",
				},
				method: "GET",
				summary: "Read a tedi's durable code execution",
			})
			.input(GetTediCodeExecutionInputSchema)
			.output(GetTediCodeExecutionOutputSchema),
		approveTediCodeExecution: oc
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.admin",
					scopeTool: "approve_tedi_code_execution",
				},
				method: "POST",
				summary: "Approve and resume a tedi's durable code execution",
			})
			.input(GetTediCodeExecutionInputSchema)
			.output(TediDurableCodeOutputSchema),
		rejectTediCodeExecution: oc
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.admin",
					scopeTool: "reject_tedi_code_execution",
				},
				method: "POST",
				summary: "Reject a tedi's pending durable code action",
			})
			.input(RejectTediCodeExecutionInputSchema)
			.output(RejectTediCodeExecutionOutputSchema),
		rollbackTediCodeExecution: oc
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.admin",
					scopeTool: "rollback_tedi_code_execution",
				},
				method: "POST",
				summary: "Compensate a tedi's durable code execution",
			})
			.input(GetTediCodeExecutionInputSchema)
			.output(RollbackTediCodeExecutionOutputSchema),
		recoverTediCodeExecution: oc
			.route({
				mcp: {
					requireToolBinding: true,
					fixedScope: "mcp:tedis.admin",
					scopeTool: "recover_tedi_code_execution",
				},
				method: "POST",
				summary: "Record an interrupted stale durable execution without replay",
			})
			.input(RecoverTediCodeExecutionInputSchema)
			.output(RecoverTediCodeExecutionOutputSchema),
	};
}
