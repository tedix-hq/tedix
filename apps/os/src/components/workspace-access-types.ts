import type {
	OsCollaborator,
	OsCollaboratorRole,
} from "@tedix/api-contract/schemas/os-collaborators";

export const ROLE_VERB: Record<OsCollaboratorRole, string> = {
	use: "use",
	build: "build",
};

export type InviteResult = {
	added: OsCollaborator[];
	/** `noAccount` marks an address that can still be invited to the team. */
	failed: { email: string; message: string; noAccount?: boolean }[];
};

/** Marks the Copy link button beside General access as the one just used. */
export const OWN_LINK = "own";

/**
 * What General access can be set to. Workspace links need a Tedix sign-in
 * and join people at a role; the public link needs no account and shows the
 * apps only.
 */
export type AccessChoice = "restricted" | "link:use" | "link:build" | "public";

export type WorkspaceAccessProps = {
	workspaceId: string;
	visibility?: "org" | "private";
};
