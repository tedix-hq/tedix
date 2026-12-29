import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import {
	type AnyProcedureContract,
	type InferRouterContractOutputs,
	oc,
} from "@orpc/contract";
import * as z from "zod";
import { AppRuntimeFilesSha256Schema } from "../schemas/os-app-runtime";
import {
	listLimitSchema,
	workspaceIdInput,
} from "../schemas/os-workspace-procedure-schemas";
import { OsWorkspaceSchema } from "../schemas/os-workspaces";
import { osCollaboratorsContract } from "./os-collaborators";
import { gadgetsContract } from "./os-workspaces-gadgets";
import { outputsContract } from "./os-workspaces-outputs";
import { resourcesContract } from "./os-workspaces-resources";

/** What another read answers, or null when that read failed. */
function answerOf<Contract extends AnyProcedureContract>(contract: Contract) {
	const [schema] = contract["~orpc"].outputSchemas ?? [];
	return z.nullable(
		(schema ?? z.never()) as unknown as z.ZodType<
			InferRouterContractOutputs<Contract>
		>,
	);
}

export const workspaceOpenItemContract = {
	openItem: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/open-item",
			summary: "Read what a workspace page needs to show one file or app",
			description:
				"One reply with the answers of the separate reads the page would make: your access, the workspace, its first files, apps and sources, and the opened file with its app, session and code. Without access it returns FORBIDDEN. A part that could not be read is null; read it on its own.",
			// The page's own shortcut. Each part has its own read tool.
			mcp: { hidden: true },
		})
		.input(
			workspaceIdInput.extend({
				itemType: z
					.enum(["output", "gadget"])
					.describe("Whether itemId names a file or an app"),
				itemId: z.string().uuid(),
				limit: listLimitSchema.describe("Rows of each list"),
				knownFilesSha256: z
					.array(AppRuntimeFilesSha256Schema)
					.max(32)
					.optional()
					.describe("Hashes of app files the caller already holds"),
			}),
		)
		.output(
			z.object({
				access: answerOf(osCollaboratorsContract.access).unwrap(),
				workspace: z
					.object({
						workspace: OsWorkspaceSchema,
						url: z.string().url().nullable(),
					})
					.nullable(),
				gadgets: answerOf(gadgetsContract.list),
				outputs: answerOf(outputsContract.list),
				resources: answerOf(resourcesContract.list),
				output: answerOf(outputsContract.get),
				gadget: answerOf(gadgetsContract.get),
				opened: answerOf(osCollaboratorsContract.open),
				code: answerOf(gadgetsContract.getCode),
			}),
		),
};
