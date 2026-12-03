const ALLOWED_STATUS = new Set(["open", "in_progress", "done"]);

export class App {
	ctx: {
		storage: {
			kv: {
				get: (key: string) => unknown;
				put: (key: string, value: unknown) => void;
			};
		};
	};
	env: {
		CONFIG?: { settings?: Record<string, any> };
		TEDIX: {
			outputsRead: (
				slot: string,
				args: Record<string, never>,
			) => Promise<{ revision: { content: any } }>;
		};
	};

	constructor(ctx: App["ctx"], env: App["env"]) {
		this.ctx = ctx;
		this.env = env;
	}

	getStatuses(): Record<string, string> {
		const saved = this.ctx.storage.kv.get("statuses");
		if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
		const out: Record<string, string> = {};
		for (const [id, status] of Object.entries(
			saved as Record<string, unknown>,
		)) {
			if (typeof status === "string" && ALLOWED_STATUS.has(status)) {
				out[id] = status;
			}
		}
		return out;
	}

	async listItems() {
		const settings = this.env.CONFIG?.settings ?? {};
		const slot = String(settings.slot ?? "");
		if (!slot) throw new Error("slot_unbound");
		const { revision } = await this.env.TEDIX.outputsRead(slot, {});
		const content = revision.content;
		const headers: string[] = Array.isArray(content?.columns)
			? content.columns.map((c: any) => String(c ?? "").trim())
			: ((content?.workbook?.sheets?.[0]?.rows?.[0] ?? []) as any[]).map(
					(c: any) =>
						String(
							c && typeof c === "object"
								? (c.value ?? c.input ?? "")
								: (c ?? ""),
						).trim(),
				);
		const dataRows: any[][] = Array.isArray(content?.columns)
			? (content?.rows ?? [])
			: ((content?.workbook?.sheets?.[0]?.rows ?? []).slice(1) as any[][]);
		if (!headers.length || !dataRows.length) return [];
		const cols = settings.columns ?? {};
		const idxOf = (name: string) => headers.indexOf(name);
		const idIdx = idxOf(cols.id ?? "ID");
		const titleIdx = idxOf(cols.title ?? "Title");
		const ownerIdx = idxOf(cols.owner ?? "Owner");
		const prioIdx = idxOf(cols.priority ?? "Priority");
		const saved = this.getStatuses();

		return dataRows.map((cells: any[], rIdx) => {
			const cellVal = (i: number) => {
				if (i < 0) return "";
				const cell = cells?.[i];
				return String(
					cell && typeof cell === "object"
						? (cell.value ?? cell.input ?? "")
						: (cell ?? ""),
				);
			};
			const id = cellVal(idIdx) || `row-${rIdx + 1}`;
			return {
				id,
				title: cellVal(titleIdx),
				owner: cellVal(ownerIdx),
				priority: cellVal(prioIdx),
				status: saved[id] ?? "open",
			};
		});
	}

	setStatus(id: unknown, nextStatus: unknown) {
		if (typeof id !== "string" || !id || id.length > 120)
			throw new Error("bad_arguments");
		if (typeof nextStatus !== "string" || !ALLOWED_STATUS.has(nextStatus))
			throw new Error("bad_arguments");
		const saved = this.getStatuses();
		saved[id] = nextStatus;
		this.ctx.storage.kv.put("statuses", saved);
		return { id, status: nextStatus };
	}
}
