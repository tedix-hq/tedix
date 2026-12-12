import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OsDocumentPatchOpSchema } from "@tedix/api-contract/schemas/os-output-content";
import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { expect, it } from "vite-plus/test";
import * as z from "zod";
import { buildOutputsWebMcpTools } from "@/components/outputs-webmcp-tools";

type JsonSchema = {
	properties?: Record<string, JsonSchema>;
	required?: readonly string[];
	items?: JsonSchema;
	oneOf?: readonly JsonSchema[];
	const?: string;
};

interface ContractProcedure {
	"~orpc": { inputSchemas?: readonly unknown[] };
}

const outputsTools = new Map(
	buildOutputsWebMcpTools().map((tool) => [tool.name, tool]),
);

function tool(name: string): WebMcpToolDef {
	const found = outputsTools.get(name);
	if (!found) throw new Error(`tool ${name} is not built`);
	return found;
}

function schemaOf(name: string): JsonSchema {
	return tool(name).inputSchema as JsonSchema;
}

function asZodObject(schema: unknown): z.ZodObject<z.ZodRawShape> {
	let current = schema as z.ZodType;
	for (;;) {
		const def = current.def as { type?: string; innerType?: z.ZodType };
		if (
			(def.type === "optional" ||
				def.type === "default" ||
				def.type === "nullable") &&
			def.innerType
		) {
			current = def.innerType;
			continue;
		}
		break;
	}
	if (!(current instanceof z.ZodObject)) {
		throw new Error("expected a zod object schema");
	}
	return current;
}

it("every CAS write tool requires expectedRevision the contract keeps optional", () => {
	const outputsContract = osWorkspacesContract.outputs;
	const pairs: Array<[string, ContractProcedure]> = [
		["revise_output", outputsContract.revise],
		["patch_document", outputsContract.patchDocument],
		["patch_slides", outputsContract.patchSlides],
		["set_sheet_range", outputsContract.setSheetRange],
	];
	for (const [toolName, procedure] of pairs) {
		expect(
			schemaOf(toolName).required ?? [],
			`${toolName} no longer requires expectedRevision`,
		).toContain("expectedRevision");
		// If the contract makes expectedRevision required, the tool's deliberate
		// extra strictness is no longer needed and this guard should be revisited.
		const field = asZodObject(procedure["~orpc"].inputSchemas?.[0]).shape[
			"expectedRevision"
		] as z.ZodType;
		expect(
			field.isOptional(),
			`${toolName}: contract expectedRevision is no longer optional`,
		).toBe(true);
	}
});

it("patch_document op discriminators equal OsDocumentPatchOpSchema's", () => {
	const toolOps = (
		schemaOf("patch_document").properties?.["ops"]?.items?.oneOf ?? []
	).map((branch) => branch.properties?.["op"]?.const);
	const contractOps = (
		OsDocumentPatchOpSchema as unknown as { options: readonly unknown[] }
	).options.map(
		(option) =>
			(asZodObject(option).shape["op"] as unknown as { value: string }).value,
	);
	expect([...toolOps].sort()).toEqual([...contractOps].sort());
});
