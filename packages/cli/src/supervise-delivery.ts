import type { DeliveryVia } from "./hooks/decision-capture-state";
import type { JsonObject } from "./hooks/hook-json";

export type LeadHost =
	| "claude-code"
	| "codex"
	| "cursor"
	| "antigravity"
	| "devin"
	| "opencode";

export interface LeadDelivery {
	via?: DeliveryVia;
	done?: Promise<boolean>;
	reason?: string;
	unconfirmed?: boolean;
}

/** All supervisor deliveries use the same lifecycle, independent of the CLI. */
export interface LeadDriver {
	open?(session: string): boolean | undefined;
	deliver(
		session: string,
		message: string,
		cwd: string,
		deliveryKey?: string,
	): Promise<LeadDelivery>;
}

interface ResumeResult {
	started: boolean;
	done: Promise<boolean>;
}

export interface ResumeDriver {
	resume(session: string, message: string, cwd: string): Promise<ResumeResult>;
}

/** Native JSON streams and Devin's ATIF export both carry a session identifier. */
export function resumeReceipt(text: string): {
	sessions: string[];
	failed: boolean;
} {
	let rows: JsonObject[];
	try {
		rows = [JSON.parse(text)];
	} catch {
		rows = text.split("\n").flatMap((line) => {
			try {
				return [JSON.parse(line)];
			} catch {
				return [];
			}
		});
	}
	return {
		sessions: rows.flatMap((row) => {
			if (!row || typeof row !== "object") return [];
			const id =
				row.conversation_id ??
				row.result?.conversation_id ??
				row.thread_id ??
				row.session_id ??
				row.sessionID ??
				row.chat_id ??
				row.chatId;
			return typeof id === "string" ? [id] : [];
		}),
		failed: rows.some(
			(row) =>
				row?.type === "error" ||
				row?.is_error === true ||
				(row?.event === "result" && row?.result?.status !== "SUCCESS"),
		),
	};
}

export function headlessLeadDriver(
	driver: ResumeDriver,
	open?: LeadDriver["open"],
): LeadDriver {
	return {
		open,
		async deliver(session, message, cwd) {
			const run = await driver.resume(session, message, cwd);
			return run.started
				? { via: "supervisor_resume", done: run.done }
				: {
						reason:
							"headless resume did not confirm this session; not delivered",
					};
		},
	};
}
