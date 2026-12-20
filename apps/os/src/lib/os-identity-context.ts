import { createContext } from "react";

export interface OsIdentity {
	name: string;
	email: string;
	subject?: string;
	avatarUrl?: string | null;
	agentSession?: true;
	agentOrganizationId?: string;
}

export const OsIdentityContext = createContext<OsIdentity | null>(null);
