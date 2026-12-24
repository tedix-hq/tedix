import { parse, type ParseError } from "jsonc-parser";
import { isRecord } from "@tedix/api-contract/utils/is-record";

function config(source: string): Record<string, unknown> {
	const errors: ParseError[] = [];
	const value: unknown = parse(source, errors, { allowTrailingComma: true });
	if (errors.length || !isRecord(value))
		throw new Error("Invalid publication configuration");
	return value;
}

export function toolPublicationTarget(dbSource: string, apiSource: string) {
	const db = config(dbSource);
	const base = config(apiSource);
	const production =
		isRecord(base.env) && isRecord(base.env.production)
			? base.env.production
			: {};
	const api = { ...base, ...production };
	const binding = (value: unknown, name: string) =>
		Array.isArray(value)
			? value.find(
					(row): row is Record<string, unknown> =>
						isRecord(row) && row.binding === name,
				)
			: undefined;
	const database = binding(db.d1_databases, "DB");
	const apiDatabase = binding(production.d1_databases, "DB");
	const workflow = binding(production.workflows, "TOOL_SCHEMA_SYNC_WORKFLOW");
	if (
		typeof database?.database_id !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			database.database_id,
		) ||
		database.database_id === "00000000-0000-0000-0000-000000000000" ||
		apiDatabase?.database_id !== database.database_id ||
		(db.account_id && api.account_id && db.account_id !== api.account_id) ||
		typeof workflow?.name !== "string" ||
		!/^[a-zA-Z0-9_-]+$/.test(workflow.name) ||
		workflow.class_name !== "ToolSchemaSyncWorkflow"
	) {
		throw new Error(
			"Publication workflow and migration DB must use the same explicit installation binding",
		);
	}
	// Wrangler does not inherit vars into an environment, so only the
	// production environment's own value counts; without one the API serves D1.
	const servingStore =
		(isRecord(production.vars) ? production.vars.CORE_STORE : undefined) ??
		"d1";
	if (servingStore !== "d1" && servingStore !== "postgres")
		throw new Error("Publication target has an unknown CORE_STORE");
	return { workflowName: workflow.name, servingStore };
}
