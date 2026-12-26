import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	OsGadgetStateKeySchema,
	OsGadgetStateValueSchema,
	OsGadgetStateRecordSchema,
	OsGadgetStateExecutionSchema,
	OsGadgetStateMutationResultSchema,
} from "../schemas/os-gadget-state";
const scope = z.object({
	workspaceId: z.string().uuid(),
	gadgetId: z.string().uuid(),
});
const read = scope.extend({
	execution: OsGadgetStateExecutionSchema.optional(),
});
const mutation = scope.extend({
	execution: OsGadgetStateExecutionSchema.optional(),
	key: OsGadgetStateKeySchema,
	expectedRevision: z.number().int().nonnegative(),
	idempotencyKey: z.string().min(1).max(160),
});
const keyLimitError = {
	UNPROCESSABLE_CONTENT: {
		message: "App state key limit reached",
		data: z.object({ reason: z.literal("key_limit_reached") }),
	},
};
/** Canonical persistent application state; no provider credentials or independent execution authority. */
export const osGadgetStateContract = oc
	.route({ tags: ["os-gadget-state"], prefix: "/os-gadget-state" })
	.errors(baseErrors)
	.router({
		get: oc
			.route({
				method: "POST",
				path: "/get",
				summary: "Read one app state record",
				mcp: {
					tool: "get_os_gadget_state",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(read.extend({ key: OsGadgetStateKeySchema }).strict())
			.output(z.object({ record: OsGadgetStateRecordSchema.nullable() })),
		list: oc
			.route({
				method: "POST",
				path: "/list",
				summary: "List App state keys with literal prefix and cursor",
				mcp: {
					tool: "list_os_gadget_state",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(
				read
					.extend({
						prefix: OsGadgetStateKeySchema.optional(),
						after: OsGadgetStateKeySchema.optional(),
						limit: z.number().int().min(1).max(100).default(50),
					})
					.strict(),
			)
			.output(
				z.object({
					items: z.array(OsGadgetStateRecordSchema),
					nextAfter: OsGadgetStateKeySchema.nullable(),
				}),
			),
		put: oc
			.route({
				method: "POST",
				path: "/put",
				summary: "Compare and set durable app state",
				mcp: {
					tool: "put_os_gadget_state",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.errors(keyLimitError)
			.input(mutation.extend({ value: OsGadgetStateValueSchema }).strict())
			.output(OsGadgetStateMutationResultSchema),
		delete: oc
			.route({
				method: "POST",
				path: "/delete",
				summary: "Compare and tombstone durable app state",
				mcp: {
					hidden: true,
					retired: true,
					tool: "delete_os_gadget_state",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.errors(keyLimitError)
			.input(mutation.strict())
			.output(OsGadgetStateMutationResultSchema),
		ownerDelete: oc
			.route({
				method: "POST",
				path: "/owner-delete",
				summary: "Delete one saved app record as the app's owner or builder",
				description:
					"A signed-in person with the build role (or the workspace owner) deletes a record from the app's Data view. It writes a tombstone at expectedRevision + 1 and replays the settled result for a repeated idempotencyKey. No running app is needed.",
				mcp: {
					tool: "delete_os_gadget_state_as_owner",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(
				scope
					.extend({
						key: OsGadgetStateKeySchema,
						expectedRevision: z.number().int().positive(),
						idempotencyKey: z.string().min(1).max(160),
					})
					.strict(),
			)
			.output(OsGadgetStateMutationResultSchema),
	});
