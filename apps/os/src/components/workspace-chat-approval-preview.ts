import type { BadgeVariant } from "@/components/kumo/badge";
import type { ChatApproval } from "@/lib/workspace-chat-state";

export function approvalStatus(approval: ChatApproval) {
	if (approval.execution?.status === "applied") return "Applied";
	if (approval.execution?.status === "failed") return "Failed";
	if (approval.execution?.status === "unknown") return "Unknown";
	if (approval.decision === "deny") return "Denied";
	if (approval.automatic) return "Applying…";
	if (approval.decision === "approve") return "Approved";
	return "Waiting for approval";
}

export function approvalBadge(approval: ChatApproval): BadgeVariant {
	if (approval.execution?.status === "applied") return "success";
	if (approval.execution?.status === "failed") return "error";
	if (approval.execution?.status === "unknown") return "warning";
	if (approval.decision === null && !approval.automatic) return "warning";
	return "secondary";
}

export function objectValue(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function blockPreview(value: unknown): string {
	const block = objectValue(value);
	if (!block) return "";
	if (typeof block.text === "string") return block.text;
	if (Array.isArray(block.items))
		return block.items
			.map((item) =>
				typeof item === "string" ? item : objectValue(item)?.text,
			)
			.filter((item) => typeof item === "string")
			.join("\n");
	if (Array.isArray(block.rows))
		return [block.headers, ...block.rows]
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n");
	return "";
}

export function approvalPreview(input: Record<string, unknown> | null): string {
	if (!input) return "";
	if (
		typeof input.requestId === "string" &&
		typeof input.expectedRequestVersion === "number" &&
		typeof input.body === "string"
	)
		return input.body;
	// A person's current priorities (`person.savePriorities`).
	if (typeof input.replace === "boolean" && typeof input.text === "string") {
		if (!input.text) return "Remove all saved priorities";
		return `${input.replace ? "Replace all saved priorities with" : "Add to saved priorities"}:\n${input.text}`;
	}
	if (Array.isArray(input.cells))
		return `Edit cells at row ${Number(input.startRow ?? 0) + 1}, column ${Number(input.startColumn ?? 0) + 1}:\n${input.cells
			.slice(0, 6)
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")}`.slice(0, 2_000);
	if (Array.isArray(input.ops)) {
		const hidden = input.ops.length - 6;
		const shown = input.ops
			.slice(0, 6)
			.map((value) => {
				const operation = objectValue(value);
				if (!operation) return "";
				if (operation.op === "move")
					return `Move slide ${Number(operation.from) + 1} to position ${Number(operation.to) + 1}`;
				const position =
					typeof operation.index === "number"
						? ` at position ${operation.index + 1}`
						: "";
				const unit =
					operation.slide || input.kind === "presentation" ? "slide" : "block";
				const action =
					operation.op === "delete"
						? `Delete a ${unit}${position}`
						: operation.op === "insert"
							? `Insert a ${unit}${position}`
							: `Replace a ${unit}${position}`;
				const slide = objectValue(operation.slide);
				const text = slide
					? [
							slide.title,
							...(Array.isArray(slide.bullets) ? slide.bullets : []),
							slide.notes,
						]
							.filter((value) => typeof value === "string")
							.join("\n")
					: blockPreview(operation.block);
				return text ? `${action}: ${text}` : action;
			})
			.join("\n")
			.slice(0, 2_000);
		return hidden > 0
			? `${shown}\n… and ${hidden} more ${hidden === 1 ? "operation" : "operations"} not shown`
			: shown;
	}
	const content = objectValue(input.content);
	if (Array.isArray(content?.blocks))
		return content.blocks
			.map(blockPreview)
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 2_000);
	if (Array.isArray(content?.rows))
		return content.rows
			.slice(0, 6)
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")
			.slice(0, 2_000);
	if (Array.isArray(content?.slides))
		return content.slides
			.slice(0, 6)
			.map((slide) => {
				const value = objectValue(slide);
				return typeof value?.title === "string" ? value.title : "";
			})
			.filter(Boolean)
			.join("\n")
			.slice(0, 2_000);
	// A new app: what it is for, the workspace files it may read, then the
	// files it starts with. An existing app asking to read files names them.
	const mayRead = Array.isArray(input.mayRead)
		? input.mayRead.filter((title) => typeof title === "string")
		: [];
	const reads = mayRead.length ? `May read: ${mayRead.join(", ")}` : "";
	const files = objectValue(input.files);
	if (files)
		return [
			typeof input.description === "string" ? input.description : "",
			reads,
			`Files: ${Object.keys(files).join(", ")}`,
		]
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 2_000);
	if (reads) return reads.slice(0, 2_000);
	if (typeof input.description === "string")
		return input.description.slice(0, 2_000);
	return "";
}
