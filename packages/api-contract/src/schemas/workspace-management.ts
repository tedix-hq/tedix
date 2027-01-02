import * as z from "zod";
import { AcknowledgeDependentsSchema } from "./common";
import { nameSchema } from "./os-workspace-procedure-schemas";
import { OsWorkspaceVisibilitySchema } from "./os-workspaces";

/**
 * What the agent answering a chat may do with the sender's workspaces.
 * Inviting people, links, ownership, agent access and memory rules are left out
 * on purpose: a person decides those in Tedix OS. Permanent deletion and
 * opening a workspace to every member always ask first.
 */
const workspaceId = z.uuid();
const projectId = z.uuid();
const description = z.string().trim().max(2000);

export const WorkspaceManagementActionSchema = z.discriminatedUnion("method", [
	z.strictObject({
		method: z.literal("list"),
		search: z.string().trim().max(200).optional(),
		status: z.enum(["active", "archived"]).default("active"),
		offset: z.number().int().min(0).default(0),
	}),
	z.strictObject({ method: z.literal("get"), workspaceId }),
	z.strictObject({
		method: z.literal("create"),
		name: nameSchema,
		description: description.optional(),
		/** Private unless the person asked for one every member can open. */
		visibility: OsWorkspaceVisibilitySchema.default("private"),
	}),
	z
		.strictObject({
			method: z.literal("update"),
			workspaceId,
			name: nameSchema.optional(),
			description: description.nullable().optional(),
			/** private: only the sender and people they invited; org: every member. */
			visibility: OsWorkspaceVisibilitySchema.optional(),
		})
		.refine(
			(input) =>
				input.name !== undefined ||
				input.description !== undefined ||
				input.visibility !== undefined,
			"Give a new name, description or visibility.",
		),
	z.strictObject({
		method: z.literal("setFavorite"),
		workspaceId,
		favorite: z.boolean(),
	}),
	z.strictObject({
		method: z.enum(["archive", "restore", "listProjects"]),
		workspaceId,
	}),
	z.strictObject({
		method: z.literal("delete"),
		workspaceId,
		acknowledgeDependents: AcknowledgeDependentsSchema,
	}),
	z.strictObject({
		method: z.enum(["linkProject", "unlinkProject"]),
		workspaceId,
		projectId,
	}),
]);

export type WorkspaceManagementAction = z.output<
	typeof WorkspaceManagementActionSchema
>;

export const WorkspaceManagementRequestSchema = z.strictObject({
	organizationId: z.string().min(1),
	/** The workspace the chat is in. */
	workspaceId,
	/** The signed-in person who sent the turn. */
	userId: z.string().min(1),
	turnId: z.string().min(1),
	action: WorkspaceManagementActionSchema,
});

export type WorkspaceManagementRequest = z.input<
	typeof WorkspaceManagementRequestSchema
>;

export interface ManagedWorkspace {
	id: string;
	name: string;
	description: string | null;
	visibility: "org" | "private";
	status: "active" | "archived";
	/** The chat this is read from is in this workspace. */
	current: boolean;
}

export type WorkspaceManagementValue =
	| {
			workspace: ManagedWorkspace;
			/** After a change to private: whether the sender alone can open it now. */
			onlyYou?: boolean;
	  }
	| {
			/** `favorite` is the sender's own mark, left out where others can read it. */
			workspaces: Array<ManagedWorkspace & { favorite?: boolean }>;
			nextOffset: number | null;
	  }
	| { workspaceId: string; favorite: boolean }
	| { workspaceId: string; name: string; deleted: true }
	| { workspaceId: string; projects: Array<{ id: string; name: string }> }
	| { workspaceId: string; projectId: string; linked: boolean };

/** `refused` means nothing changed; any other failure is thrown. */
export type WorkspaceManagementResult =
	| { status: "ok"; value: WorkspaceManagementValue }
	| { status: "refused"; message: string };
