import { randomUUID } from "node:crypto";
import {
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	credentialDirectory,
	type CredentialStoreOpts,
} from "./credential-store";

interface Selection {
	root: string;
	branch: string;
	workItemId: string;
}
interface OutputSelection {
	root: string;
	branch: string;
	osWorkspaceId: string;
	contextOutputId: string;
}
export interface ContextTarget {
	/** Exact consent-selected tenant ID for the shared Connect gateway. */
	organization?: string;
	workspace: string;
	org: string;
	mcpUrl: string;
	projectId: string;
}
export interface ChatSelection {
	target?: ContextTarget;
	root: string;
	branch: string;
	sessionId: string;
	workItemId?: string;
	osWorkspaceId?: string;
	contextOutputId?: string;
}
export interface Binding extends ContextTarget {
	commonDir: string;
	origin: string;
	selections: Selection[];
	outputs?: OutputSelection[];
	chats?: ChatSelection[];
	scopeRoutingHint?: boolean;
}
export interface PreferenceSelection {
	workspace: string;
	org: string;
	mcpUrl: string;
	osWorkspaceId: string;
	contextOutputId: string;
}
export interface AgentContextStore {
	version: 1;
	repositories: Binding[];
	preferences?: PreferenceSelection[];
	/** Explicit per-organization opt-in for recording turn ends and replies. */
	decisionCapture?: CaptureOptIn[];
	/**
	 * Organization for sessions outside a bound repository when the profile
	 * serves several. Re-checked against the profile's selection at every use.
	 */
	defaultOrganization?: DefaultOrganization;
}
export interface DefaultOrganization {
	workspace: string;
	organization: string;
}
export interface CaptureOptIn extends Omit<
	PreferenceSelection,
	"osWorkspaceId" | "contextOutputId"
> {
	/**
	 * Project inbox for sessions outside a bound repository. Unset: the one
	 * project this organization's repository bindings share, if exactly one.
	 */
	projectId?: string;
}

export const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function storePath(options?: CredentialStoreOpts): string {
	return join(credentialDirectory(options), "agent-contexts.json");
}

export function readStore(options?: CredentialStoreOpts): AgentContextStore {
	const path = storePath(options);
	if (!existsSync(path)) return { version: 1, repositories: [] };
	const contents = readFileSync(path, "utf8");
	const invalidStoreMessage =
		"Invalid local agent-context store; inspect setup agents context before enabling reads";
	let value: AgentContextStore | null;
	try {
		value = JSON.parse(contents);
	} catch {
		throw new Error(invalidStoreMessage);
	}
	if (
		value === null ||
		typeof value !== "object" ||
		value.version !== 1 ||
		!Array.isArray(value.repositories)
	)
		throw new Error(invalidStoreMessage);
	return value;
}

export function writeStore(
	store: AgentContextStore,
	options?: CredentialStoreOpts,
): void {
	const path = storePath(options);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function pinnedDefault(
	store: AgentContextStore,
): DefaultOrganization | undefined {
	const pinned = store.defaultOrganization;
	return pinned &&
		typeof pinned === "object" &&
		typeof pinned.workspace === "string" &&
		WORKSPACE.test(pinned.workspace) &&
		typeof pinned.organization === "string" &&
		pinned.organization.length > 0 &&
		pinned.organization.length <= 256
		? pinned
		: undefined;
}

/** Read the existing saved choice; callers must check current consent. */
export function savedDefaultOrganization(
	workspace: string,
	options?: CredentialStoreOpts,
): string | undefined {
	const pinned = pinnedDefault(readStore(options));
	return pinned?.workspace === workspace ? pinned.organization : undefined;
}
