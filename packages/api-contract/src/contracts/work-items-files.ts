import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	ConfirmTaskFileUploadInputSchema,
	GetTaskFileResultSchema,
	RequestTaskFileUploadInputSchema,
	RequestTaskFileUploadResultSchema,
	TaskFileReferenceSchema,
	TaskFileSchema,
} from "../schemas/task-files";

export const workItemFileProcedures = {
	requestTaskFileUpload: oc
		.route({
			method: "POST",
			path: "/{workItemId}/files/upload",
			summary: "Request a file upload to a task",
			description:
				"Request signed upload URLs (15 min) for a photo or file of up to 200 MiB. Each successful PUT returns a JSON receipt with partNumber and etag. Pass those receipts in order to confirmTaskFileUpload. Only people and agents who can read the task can open its files.",
			mcp: {
				tool: "request_work_item_file_upload",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(RequestTaskFileUploadInputSchema)
		.output(RequestTaskFileUploadResultSchema),

	confirmTaskFileUpload: oc
		.route({
			method: "POST",
			path: "/{workItemId}/files/confirm",
			summary: "Add an uploaded file to its task",
			description:
				"Confirm with the fileId from requestTaskFileUpload and the ordered receipts from the PUT responses. The file then shows on the task. To show it in a comment too, pass its fileId in fileIds when adding the comment. Safe to retry.",
			mcp: {
				tool: "confirm_work_item_file_upload",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(ConfirmTaskFileUploadInputSchema)
		.output(TaskFileSchema),

	getTaskFile: oc
		.route({
			method: "GET",
			path: "/{workItemId}/files/{fileId}",
			summary: "Open a file on a task",
			description:
				"Get a 5-minute link to a photo or file on a task. Opening it still requires the caller's credential and access to the task.",
			mcp: {
				tool: "get_work_item_file",
				kind: "read",
				scope: "mcp:work.read",
			},
		})
		.input(TaskFileReferenceSchema)
		.output(GetTaskFileResultSchema),

	removeTaskFile: oc
		.route({
			method: "DELETE",
			path: "/{workItemId}/files/{fileId}",
			summary: "Delete a file from a task",
			description:
				"Permanently delete a file from a task. Only whoever added it, or an organization owner or admin, can.",
			mcp: {
				tool: "remove_work_item_file",
				kind: "destructive",
				scope: "mcp:work.write",
			},
		})
		.input(TaskFileReferenceSchema)
		.output(z.object({ removed: z.boolean() })),
};
