import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";

/** Private `tools/call` metadata; never a tool argument the model can write. */
export const WORKSPACE_VIEWER_META_KEY = "tedix/workspace-viewer";
export const WORKSPACE_VIEWER_HEADER = "X-Tedix-Workspace-Viewer";

const ISSUER = "tedix:workspace-chat";
const AUDIENCE = "tedix:work-activity";
const TYPE = "tedix.workspace-viewer";
/** Covers a cold tool connection plus one call. */
const TTL_SECONDS = 120;

const WorkspaceViewerSchema = z.object({
	organizationId: z.string().min(1),
	/** The answering tedi. Only this tedi can present the token. */
	tediId: z.string().min(1),
	/** Sign-in subject of the person who sent the chat message. */
	viewerSubject: z.string().min(1),
	workspaceId: z.string().min(1),
	conversationId: z.string().min(1),
});
export type WorkspaceViewer = z.infer<typeof WorkspaceViewerSchema>;

/** Kept separate from every other use of the shared secret. */
async function signingKey(secret: string) {
	if (!secret) throw new Error("Workspace viewer signing unavailable");
	const encoder = new TextEncoder();
	const source = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		"HKDF",
		false,
		["deriveBits"],
	);
	return new Uint8Array(
		await crypto.subtle.deriveBits(
			{
				name: "HKDF",
				hash: "SHA-256",
				salt: encoder.encode(ISSUER),
				info: encoder.encode(AUDIENCE),
			},
			source,
			256,
		),
	);
}

/**
 * Names the signed-in person a tedi is answering in a workspace chat. It says
 * who is asking and grants nothing: the API still reads that person's current
 * membership and applies the tedi's own access.
 */
export async function issueWorkspaceViewerToken(
	secret: string,
	viewer: WorkspaceViewer,
	now = Math.floor(Date.now() / 1000),
): Promise<string> {
	return new SignJWT({ viewer: WorkspaceViewerSchema.parse(viewer) })
		.setProtectedHeader({ alg: "HS256", typ: TYPE })
		.setIssuer(ISSUER)
		.setAudience(AUDIENCE)
		.setIssuedAt(now)
		.setExpirationTime(now + TTL_SECONDS)
		.sign(await signingKey(secret));
}

/** Throws unless the token is genuine, current and meant for Work activity. */
export async function verifyWorkspaceViewerToken(
	secret: string,
	token: string,
): Promise<WorkspaceViewer> {
	const { payload } = await jwtVerify(token, await signingKey(secret), {
		issuer: ISSUER,
		audience: AUDIENCE,
		algorithms: ["HS256"],
		typ: TYPE,
		maxTokenAge: TTL_SECONDS,
		requiredClaims: ["exp"],
	});
	return WorkspaceViewerSchema.parse(payload.viewer);
}
