import { parseInput } from "./call-failure";
import {
	WorkspaceFileActionSchema,
	type WorkspaceFileAction,
	type WorkspaceFileUndo,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { UndoPlan } from "@tedix/agent-governance/types";

const fileBindings = {
	outputs: {
		kind: "output",
		id: "outputId",
		methods: ["rename", "archive", "restore", "move", "duplicate"],
	},
	apps: { kind: "app", id: "appId", methods: ["rename", "archive", "restore"] },
	resources: {
		kind: "resource",
		id: "resourceId",
		methods: ["rename", "remove", "setWorkspaceIcon"],
	},
} as const;

export function isWorkspaceFileAction(
	binding: string,
	method: string,
): binding is keyof typeof fileBindings {
	const entry = fileBindings[binding as keyof typeof fileBindings];
	return (
		(entry?.methods as readonly string[] | undefined)?.includes(method) ?? false
	);
}

export function isWorkspaceFileOperation(resource: string, method: string) {
	return Object.values(fileBindings).some(
		(entry) =>
			entry.kind === resource &&
			(entry.methods as readonly string[]).includes(method),
	);
}

export function parseWorkspaceFileAction(
	binding: keyof typeof fileBindings,
	method: string,
	input: unknown,
): WorkspaceFileAction {
	const { kind, id } = fileBindings[binding];
	const fields = isRecord(input) ? input : {};
	if (method === "setWorkspaceIcon")
		return parseInput(WorkspaceFileActionSchema, {
			kind: "workspace",
			method: "setIcon",
			resourceId: fields.resourceId,
		});
	const { title, name, workspaceId } = fields;
	return parseInput(WorkspaceFileActionSchema, {
		kind,
		method,
		id: fields[id],
		title,
		name,
		workspaceId,
	});
}

export const fileActionWrite = {
	riskTier: "bounded_write",
	blastRadius: "single_resource",
	undo: (_args: unknown[], value: unknown): UndoPlan | undefined => {
		if (!isRecord(value)) return undefined;
		const undo = value.undo as WorkspaceFileUndo | undefined;
		if (undo)
			return {
				kind: "compensating_call",
				call: {
					resource: undo.action.kind,
					operation: undo.action.method,
					args: [undo],
				},
			};
	},
} as const;
