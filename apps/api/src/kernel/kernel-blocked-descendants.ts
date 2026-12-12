/** Durable approval mirrors and blocked-descendant escalation alarms. */
import type { KernelDO } from "./kernel-do";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/context";
import type { KernelState } from "./kernel-state";

interface BlockedDescendantsHost {
	storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
	readonly state: KernelState;
	idName: string | undefined;
	env: CloudflareEnv;
	setState(state: KernelState): void;
	turnContext(): Promise<BaseContext>;
	ensureStorageAlarm(targetMs: number): Promise<void>;
}

export function blockedDescendantsHost(
	owner: KernelDO,
): BlockedDescendantsHost {
	return {
		storage: owner["ctx"].storage,
		get state() {
			return owner.state;
		},
		idName: owner["ctx"].id.name,
		env: owner["env"],
		setState: (state: KernelState) => owner["setState"](state),
		turnContext: () => owner["turnContext"](),
		ensureStorageAlarm: (targetMs: number) =>
			owner["ensureStorageAlarm"](targetMs),
	};
}

const BLOCKED_DESCENDANT_GRACE_MS = 90_000;
const BLOCKED_DESCENDANT_KEY = "blockedDescendantApprovals";

interface BlockedDescendantApproval {
	id: string;
	parentConversationId: string;
	childRunId: string;
	approvalRequestId: string;
	delegatedTediId: string | null;
	status: "pending" | "escalated";
	blockedAt: string;
	escalateAt: number;
	escalatedAt: string | null;
	clearedAt: string | null;
}

async function readBlockedDescendants(
	host: BlockedDescendantsHost,
): Promise<BlockedDescendantApproval[]> {
	return (
		(await host.storage.get<BlockedDescendantApproval[]>(
			BLOCKED_DESCENDANT_KEY,
		)) ?? []
	).filter((row) => !row.clearedAt);
}

async function writeBlockedDescendants(
	host: BlockedDescendantsHost,
	rows: BlockedDescendantApproval[],
): Promise<void> {
	if (rows.length === 0) {
		await host.storage.delete(BLOCKED_DESCENDANT_KEY);
	} else {
		await host.storage.put(BLOCKED_DESCENDANT_KEY, rows);
		const pendingEscalations = rows
			.filter((row) => row.status === "pending")
			.map((row) => row.escalateAt);
		if (pendingEscalations.length > 0) {
			await host.ensureStorageAlarm(Math.min(...pendingEscalations));
		}
	}
	host.setState({
		...host.state,
		approvalMirrors: Object.fromEntries(rows.map((row) => [row.id, row])),
	});
}

export async function processBlockedDescendantAlarm(
	host: BlockedDescendantsHost,
): Promise<void> {
	const rows = await readBlockedDescendants(host);
	const now = Date.now();
	const pending = rows.filter((row) => row.status === "pending");
	const due = pending.filter((row) => row.escalateAt <= now);
	const organizationId = host.idName ?? host.state.organizationId;
	if (!organizationId) return;
	if (due.length > 0) {
		const escalatedAt = new Date(now).toISOString();
		const escalatedIds = due.map((row) => row.id);
		try {
			const db = (await host.turnContext()).db;
			const { createKernelApprovalMirror, escalateKernelApprovalMirrors } =
				await import("@tedix/db/queries/kernel-approval-mirrors");
			// A failed initial projection still leaves a pending row in Home.
			for (const row of due) {
				await createKernelApprovalMirror(db, { ...row, organizationId });
			}
			// CAS + `returning()` — only rows this call moved come back, so a
			// re-armed alarm or a second DO activation cannot page twice.
			const escalated = await escalateKernelApprovalMirrors(db, {
				organizationId,
				ids: escalatedIds,
				escalatedAt,
			});
			if (escalated.length > 0) {
				// The escalation's only human-facing exit. Fail-soft inside, so the
				// inbox-wake work after this alarm step is unaffected.
				await (
					await import("../lib/approval-escalation-notify")
				).notifyApprovalEscalation(host.env, db, {
					organizationId,
					escalated,
					escalatedAt,
				});
			}
		} catch (error) {
			console.error("[KernelDO] approval mirror escalation projection failed", {
				exception: safeExceptionTopology(error),
				escalatedIds,
			});
			await host.ensureStorageAlarm(now + BLOCKED_DESCENDANT_GRACE_MS);
			return;
		}
		const dueIds = new Set(escalatedIds);
		const current = await readBlockedDescendants(host);
		for (const row of current) {
			if (row.status !== "pending" || !dueIds.has(row.id)) continue;
			row.status = "escalated";
			row.escalatedAt = escalatedAt;
		}
		await writeBlockedDescendants(host, current);
	} else if (pending.length > 0) {
		await host.ensureStorageAlarm(
			Math.min(...pending.map((row) => row.escalateAt)),
		);
	}
}

export async function mirrorChildApprovalBlocked(
	host: BlockedDescendantsHost,
	input: {
		parentConversationId: string;
		childRunId: string;
		approvalRequestId: string;
		delegatedTediId?: string | null;
	},
): Promise<void> {
	const organizationId = host.idName ?? host.state.organizationId;
	if (!organizationId) return;
	const id = [
		input.parentConversationId,
		input.childRunId,
		input.approvalRequestId,
	].join(":");
	const rows = await readBlockedDescendants(host);
	const now = Date.now();
	const row: BlockedDescendantApproval = {
		id,
		parentConversationId: input.parentConversationId,
		childRunId: input.childRunId,
		approvalRequestId: input.approvalRequestId,
		delegatedTediId: input.delegatedTediId ?? null,
		status: "pending",
		blockedAt: new Date(now).toISOString(),
		escalateAt: now + BLOCKED_DESCENDANT_GRACE_MS,
		escalatedAt: null,
		clearedAt: null,
	};
	try {
		await (
			await import("@tedix/db/queries/kernel-approval-mirrors")
		).createKernelApprovalMirror((await host.turnContext()).db, {
			...row,
			organizationId,
		});
	} catch (error) {
		console.error("[KernelDO] approval mirror insert projection failed", {
			exception: safeExceptionTopology(error),
			id,
		});
	}
	if (rows.some((row) => row.id === id)) return;
	rows.push(row);
	await writeBlockedDescendants(host, rows);
}

export async function clearChildApprovalBlocked(
	host: BlockedDescendantsHost,
	input: {
		parentConversationId: string;
		childRunId: string;
		approvalRequestId?: string | null;
	},
): Promise<void> {
	const organizationId = host.idName ?? host.state.organizationId;
	if (organizationId) {
		try {
			await (
				await import("@tedix/db/queries/kernel-approval-mirrors")
			).clearKernelApprovalMirrors((await host.turnContext()).db, {
				organizationId,
				parentConversationId: input.parentConversationId,
				childRunId: input.childRunId,
				approvalRequestId: input.approvalRequestId,
				clearedAt: new Date().toISOString(),
			});
		} catch (error) {
			console.error("[KernelDO] approval mirror clear projection failed", {
				exception: safeExceptionTopology(error),
				parentConversationId: input.parentConversationId,
				childRunId: input.childRunId,
			});
		}
	}
	const rows = await readBlockedDescendants(host);
	const next = rows.filter(
		(row) =>
			row.parentConversationId !== input.parentConversationId ||
			row.childRunId !== input.childRunId ||
			(input.approvalRequestId
				? row.approvalRequestId !== input.approvalRequestId
				: false),
	);
	if (next.length === rows.length) return;
	await writeBlockedDescendants(host, next);
}
