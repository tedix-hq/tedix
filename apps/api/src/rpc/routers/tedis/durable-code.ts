import {
	TediDurableCodeOutputSchema,
	ListTediCodeExecutionsOutputSchema,
	GetTediCodeExecutionOutputSchema,
	RejectTediCodeExecutionOutputSchema,
	RollbackTediCodeExecutionOutputSchema,
	RecoverTediCodeExecutionOutputSchema,
} from "@tedix/api-contract/schemas/tedi-durable-code";
import {
	dispatchTediDurableCode,
	projectDurableCode,
} from "./durable-code-dispatch";
import { authedTedisOs, withAuthorization } from "./helpers";

export const runTediDurableCode = authedTedisOs.runTediDurableCode
	.use(withAuthorization("tedis:update", "mcp:tedis.write"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			TediDurableCodeOutputSchema,
			await dispatchTediDurableCode(context, input.tediId, "run_durable_code", {
				code: input.code,
			}),
		),
	);
export const listTediCodeExecutions = authedTedisOs.listTediCodeExecutions
	.use(withAuthorization("tedis:read", "mcp:tedis.read"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			ListTediCodeExecutionsOutputSchema,
			await dispatchTediDurableCode(
				context,
				input.tediId,
				"list_code_executions",
				{ limit: input.limit },
			),
		),
	);
export const getTediCodeExecution = authedTedisOs.getTediCodeExecution
	.use(withAuthorization("tedis:read", "mcp:tedis.read"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			GetTediCodeExecutionOutputSchema,
			await dispatchTediDurableCode(
				context,
				input.tediId,
				"get_code_execution",
				{ execution_id: input.executionId },
			),
		),
	);
export const approveTediCodeExecution = authedTedisOs.approveTediCodeExecution
	.use(withAuthorization("tedis:update", "mcp:tedis.admin"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			TediDurableCodeOutputSchema,
			await dispatchTediDurableCode(
				context,
				input.tediId,
				"approve_code_execution",
				{ execution_id: input.executionId },
			),
		),
	);
export const rejectTediCodeExecution = authedTedisOs.rejectTediCodeExecution
	.use(withAuthorization("tedis:update", "mcp:tedis.admin"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			RejectTediCodeExecutionOutputSchema,
			await dispatchTediDurableCode(
				context,
				input.tediId,
				"reject_code_execution",
				{ execution_id: input.executionId, seq: input.seq },
			),
		),
	);
export const rollbackTediCodeExecution = authedTedisOs.rollbackTediCodeExecution
	.use(withAuthorization("tedis:update", "mcp:tedis.admin"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			RollbackTediCodeExecutionOutputSchema,
			await dispatchTediDurableCode(
				context,
				input.tediId,
				"rollback_code_execution",
				{ execution_id: input.executionId },
			),
		),
	);

export const recoverTediCodeExecution = authedTedisOs.recoverTediCodeExecution
	.use(withAuthorization("tedis:update", "mcp:tedis.admin"))
	.handler(async ({ input, context }) =>
		projectDurableCode(
			RecoverTediCodeExecutionOutputSchema,
			await dispatchTediDurableCode(
				context,
				input.tediId,
				"recover_code_execution",
				{ execution_id: input.executionId },
			),
		),
	);
