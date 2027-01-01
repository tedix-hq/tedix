import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { routingHoldPrefix } from "@tedix/api-contract/utils/work-usage-hold";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { DispatchItem } from "./lane-dispatch-projection";
import { toolChoiceKey } from "./lane-dispatch-routing";
import type { RunnerLog } from "./runner-log";

const ROUTING_RETRY_MINUTES = [5, 15, 60] as const;

type RoutingHold = {
	menu: string;
	failures: number;
	retryAt: number;
	noted: boolean;
	moveRefused?: boolean;
};

/** Runners from 14 and 15 December 2026 saved a refusal as `fenced` or `state`. */
type SavedHold = RoutingHold & { fenced?: boolean; state?: string };

function currentHold({ fenced, state, ...hold }: SavedHold): RoutingHold {
	return fenced || state !== undefined ? { ...hold, moveRefused: true } : hold;
}

type HoldHost = {
	directory: string;
	call: DispatcherCall;
	log: RunnerLog["log"];
};

export class RoutingHolds {
	private holds?: Map<string, RoutingHold>;

	constructor(private readonly host: HoldHost) {}

	get(item: DispatchItem): RoutingHold | undefined {
		if (!this.holds) {
			try {
				const saved: [string, SavedHold][] = JSON.parse(
					readFileSync(
						join(this.host.directory, "routing-holds.state"),
						"utf8",
					),
				);
				this.holds = new Map(
					saved.map(([key, hold]) => [key, currentHold(hold)]),
				);
			} catch {
				this.holds = new Map();
			}
		}
		return this.holds.get(toolChoiceKey(item));
	}

	async record(
		item: DispatchItem,
		menu: string,
		reason: string,
		refused = false,
	) {
		const previous = this.get(item);
		const key = toolChoiceKey(item);
		const failures = Math.min(
			(previous?.failures ?? 0) + 1,
			ROUTING_RETRY_MINUTES.length,
		);
		const retryAt = Date.now() + ROUTING_RETRY_MINUTES[failures - 1]! * 60_000;
		const hold: RoutingHold = {
			menu,
			failures,
			retryAt,
			noted: previous?.noted ?? false,
			...((refused || previous?.moveRefused) && { moveRefused: true }),
		};
		const holds = this.holds!;
		holds.delete(key);
		holds.set(key, hold);
		if (holds.size > 1000) {
			const oldestRetry = [...holds].find(([, entry]) => !entry.moveRefused);
			if (oldestRetry) holds.delete(oldestRetry[0]);
		}
		const prefix = routingHoldPrefix(item.version);
		const body = refused
			? `${prefix} ${reason} Routing will wait for a new Work revision before requesting another move.`
			: `${prefix} ${reason.slice(0, 1_500)} Routing will retry at ${new Date(retryAt).toISOString()} or sooner when the available routes change. The hold lifts when an eligible route is selected.`;
		this.host.log(
			refused ? "tool-choice-held" : "tool-choice-deferred",
			item.id,
			body,
		);
		// Record a refusal before reading or writing its Work comment.
		if (refused) this.save(item.id);
		if (!hold.noted) {
			try {
				const detail = await this.host.call<{
					workItem?: DispatchItem;
					comments?: WorkItemComment[];
				}>(["work", "get", item.id, "--input", '{"detail":"full"}']);
				if (detail.workItem?.version === item.version) {
					// The server keeps one comment per key, so dispatchers that race
					// past this read still leave a single note for the revision.
					if (
						!detail.comments?.some(
							(comment) =>
								comment.authorType !== "imported" &&
								comment.body.startsWith(prefix),
						)
					)
						await this.host.call([
							"work",
							"comment",
							item.id,
							"--idempotency-key",
							`routing-hold:${item.version}`,
							"--body",
							body,
						]);
					hold.noted = true;
				}
			} catch (error) {
				this.host.log("placement-hold-note-failed", item.id, String(error));
			}
		}
		if (!refused || hold.noted) this.save(item.id);
	}

	private save(itemId: string) {
		try {
			const path = join(this.host.directory, "routing-holds.state");
			const temporary = `${path}.tmp`;
			writeFileSync(temporary, JSON.stringify([...this.holds!]), {
				mode: 0o600,
			});
			renameSync(temporary, path);
		} catch (error) {
			this.host.log("placement-hold-save-failed", itemId, String(error));
		}
	}
}
