/**
 * The pictures and scans of a chat reply that a person's own computer writes.
 * The queued call names stored workspace files. When the machine takes the
 * call it gets one ticket for each file, and reads it over
 * `GET /machines/chat-file` while the call is running. The machine never
 * names a file itself.
 */

import {
	type MachineChatFileLink,
	type RunnerChatFile,
	RunnerChatFileSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import { isMachineChatTurn } from "@tedix/api-contract/schemas/machine-tool-names";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { extractBearerToken } from "@tedix/worker-kit/request-auth";
import * as z from "zod";
import {
	signKernelWsTokenPayload,
	verifySignedTokenPayload,
} from "../kernel/ws-token";
import { readWorkspaceFileManifest } from "../lib/workspace-file-manifest";
import { readQueuedMachineCall } from "./organization-machine";

const TICKET_SCOPE = "machine:chat-file";
const TICKET_TTL_MS = 5 * 60_000;

const StoredChatFilesSchema = z.object({
	workspaceId: z.string(),
	files: z.array(RunnerChatFileSchema),
});

/** Kept next to the call's input; see `readStoredMachineToolInput`. */
export const storeChatFiles = (workspaceId: string, files: RunnerChatFile[]) =>
	JSON.stringify({ workspaceId, files });

const storedChatFiles = (stored: string) =>
	StoredChatFilesSchema.parse(JSON.parse(stored));

/** Where the machine that took a call reads its files. */
export async function chatFileLinks(
	env: unknown,
	call: { orgId: string; callId: string; machineName: string; stored: string },
	now = Date.now(),
): Promise<MachineChatFileLink[]> {
	const { PLATFORM_SERVICE_TOKEN, API_URL } = env as CloudflareEnv;
	if (!PLATFORM_SERVICE_TOKEN || !API_URL) return [];
	const url = new URL("/machines/chat-file", API_URL).toString();
	return Promise.all(
		storedChatFiles(call.stored).files.map(
			async ({ name, mimeType, size }, index) => ({
				name,
				mimeType,
				size,
				url,
				ticket: await signKernelWsTokenPayload(
					{
						scope: TICKET_SCOPE,
						orgId: call.orgId,
						callId: call.callId,
						machineName: call.machineName,
						index,
						exp: now + TICKET_TTL_MS,
					},
					PLATFORM_SERVICE_TOKEN,
				),
			}),
		),
	);
}

const TicketSchema = z.object({
	scope: z.literal(TICKET_SCOPE),
	orgId: z.string(),
	callId: z.uuid(),
	machineName: z.string(),
	index: z.number().int().nonnegative(),
	exp: z.number(),
});

const refuse = (status: number, message: string) =>
	Response.json({ message }, { status });

/** One file of a running reply, while the person who asked can open the workspace. */
export async function handleMachineChatFile(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	const token = extractBearerToken(request.headers.get("Authorization"));
	const { data: ticket } = TicketSchema.safeParse(
		token &&
			(await verifySignedTokenPayload(token, env.PLATFORM_SERVICE_TOKEN)),
	);
	if (!ticket || ticket.exp <= Date.now())
		return refuse(401, "The file ticket is missing, wrong or expired");
	const gone = refuse(404, "This file is no longer available");
	const call = await readQueuedMachineCall(
		{ env },
		{ orgId: ticket.orgId, id: ticket.callId },
	);
	if (
		call?.status !== "claimed" ||
		!isMachineChatTurn(call.tool) ||
		call.requestedByType !== "user" ||
		call.machineName.toLowerCase() !== ticket.machineName.toLowerCase()
	)
		return gone;
	const { chatFiles } = JSON.parse(call.input) as { chatFiles?: string };
	if (!chatFiles) return gone;
	const { workspaceId, files } = storedChatFiles(chatFiles);
	const file = files[ticket.index];
	if (
		!file ||
		!(await withCoreStore(env, () =>
			readWorkspaceSessionRole(coreDb(env), workspaceId, call.requestedById),
		))
	)
		return gone;
	const manifest = await readWorkspaceFileManifest(
		env,
		ticket.orgId,
		workspaceId,
		file.resourceId,
	);
	if (
		!manifest?.mimeValidated ||
		manifest.mimeType !== file.mimeType ||
		manifest.size !== file.size
	)
		return gone;
	const object = await env.SKILL_ARTIFACTS.get(
		workspaceFileKey(ticket.orgId, workspaceId, file.resourceId),
	);
	if (object?.size !== file.size) return gone;
	return new Response(object.body, {
		headers: {
			"Content-Type": file.mimeType,
			"Content-Length": String(file.size),
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
