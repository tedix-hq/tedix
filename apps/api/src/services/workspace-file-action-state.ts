import type {
	WorkspaceFileState,
	WorkspaceFileUndo,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { createError, ErrorCodes } from "../rpc/orpc";

type Action = WorkspaceFileUndo["action"];

export function outputState(row: {
	id: string;
	workspaceId: string | null;
	title: string;
	status: "active" | "archived";
	currentRevisionId: string | null;
}): WorkspaceFileState {
	if (!row.workspaceId)
		throw createError(ErrorCodes.NOT_FOUND, "File is not in a workspace");
	return {
		id: row.id,
		workspaceId: row.workspaceId,
		name: row.title,
		status: row.status,
		revisionId: row.currentRevisionId,
	};
}

export function namedState(row: {
	id: string;
	workspaceId: string;
	name: string;
	status: WorkspaceFileState["status"];
	currentRevisionId?: string | null;
}): WorkspaceFileState {
	return {
		id: row.id,
		workspaceId: row.workspaceId,
		name: row.name,
		status: row.status,
		revisionId: row.currentRevisionId,
	};
}

export function agrees(
	action: Action,
	current: WorkspaceFileState,
	expected: WorkspaceFileState,
) {
	if (
		current.id !== expected.id ||
		current.workspaceId !== expected.workspaceId
	)
		return false;
	switch (action.method) {
		case "rename":
			return (
				current.name === expected.name &&
				(action.kind !== "resource" || current.status === expected.status)
			);
		case "duplicate":
			return (
				current.revisionId === expected.revisionId &&
				current.status === expected.status
			);
		case "archive":
		case "restore":
		case "remove":
			return current.status === expected.status;
		case "move":
		case "setIcon":
			return true;
	}
}

export function inverse(
	action: Action,
	before: WorkspaceFileState,
	after: WorkspaceFileState,
): Action | undefined {
	const { id } = after;
	switch (action.kind) {
		case "output":
			switch (action.method) {
				case "rename":
					return after.name === before.name
						? undefined
						: { kind: "output", method: "rename", id, title: before.name };
				case "archive":
				case "restore":
					return after.status === before.status
						? undefined
						: {
								kind: "output",
								method: before.status === "archived" ? "archive" : "restore",
								id,
							};
				case "move":
					return after.workspaceId === before.workspaceId
						? undefined
						: {
								kind: "output",
								method: "move",
								id,
								workspaceId: before.workspaceId,
							};
				case "duplicate":
					return { kind: "output", method: "archive", id };
			}
			break;
		case "app":
			if (action.method === "rename")
				return after.name === before.name
					? undefined
					: { kind: "app", method: "rename", id, name: before.name };
			return after.status === before.status
				? undefined
				: {
						kind: "app",
						method: before.status === "archived" ? "archive" : "restore",
						id,
					};
		case "workspace":
			return undefined;
		case "resource":
			if (action.method === "rename")
				return after.name === before.name
					? undefined
					: { kind: "resource", method: "rename", id, name: before.name };
			return after.status === before.status
				? undefined
				: {
						kind: "resource",
						method: before.status === "removed" ? "remove" : "restore",
						id,
					};
	}
}
