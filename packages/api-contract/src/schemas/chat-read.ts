import * as z from "zod";
import { JsonValueSchema } from "./common";

/** `/read app.tool {…}`: one read-only tool, run without an agent. */
export const ChatReadStartInputSchema = z.strictObject({
	/** Names the new chat, so a retry opens the same one. */
	requestId: z.uuid(),
	appSlug: z.string().min(1).max(120),
	toolName: z.string().min(1).max(200),
	arguments: z.record(z.string(), JsonValueSchema).default({}),
	/** The new chat reads and keeps no memory. */
	withoutMemory: z.boolean().optional(),
});

/** A finished read, as the chat keeps it. */
export interface SavedChatRead {
	conversationId: string;
	tool: string;
	/** What the person typed. */
	text: string;
	/** Markdown shown as the answer. */
	reply: string;
	status: "ok" | "error";
	durationMs: number;
	/** The start of the raw result. */
	result?: string;
	withoutMemory?: boolean;
}
