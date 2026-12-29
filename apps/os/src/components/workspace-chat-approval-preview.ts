import type { BadgeVariant } from "@/components/kumo/badge";
import { personalChange } from "@/lib/workspace-chat-approval-groups";
import type { ChatApproval } from "@/lib/workspace-chat-state";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function approvalStatus(approval: ChatApproval) {
	if (approval.execution?.status === "applied") return "Applied";
	if (approval.execution?.status === "failed") return "Failed";
	if (approval.execution?.status === "unknown") return "Unknown";
	if (approval.withdrawn) return "Not done";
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

function blockPreview(value: unknown): string {
	const block = asRecord(value);
	if (!block) return "";
	if (typeof block.text === "string") return block.text;
	if (Array.isArray(block.items))
		return block.items
			.map((item) => (typeof item === "string" ? item : asRecord(item)?.text))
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
	const args = asRecord(input.args) ?? input;
	const fields =
		typeof args.subject === "string" && ("to" in args || "recipients" in args)
			? [
					"from",
					"to",
					"recipients",
					"cc",
					"bcc",
					"subject",
					"body",
					"text",
					"attachments",
				]
			: "start" in args &&
				  "end" in args &&
				  ("summary" in args || "title" in args)
				? [
						"title",
						"summary",
						"start",
						"end",
						"timeZone",
						"location",
						"attendees",
						"description",
						"recurrence",
					]
				: [];
	if (fields.length)
		return fields
			.filter((key) => args[key] != null)
			.map((key) => {
				const raw = args[key];
				const value =
					key === "attachments"
						? (Array.isArray(raw) ? raw : [raw]).map((item) => {
								const file = asRecord(item);
								return (
									[file?.fileName, file?.filename, file?.name].find(
										(name) => typeof name === "string",
									) ?? "Attachment"
								);
							})
						: raw;
				const label = key.charAt(0).toUpperCase() + key.slice(1);
				return `${label}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`;
			})
			.join("\n");
	if (
		typeof input.requestId === "string" &&
		typeof input.expectedRequestVersion === "number" &&
		typeof input.body === "string"
	)
		return input.body;
	const change = personalChange(input);
	if (change)
		return change.lines.length
			? `${change.title}:\n${change.lines.join("\n")}`
			: change.title;
	if (Array.isArray(input.cells))
		return `Edit cells at row ${Number(input.startRow ?? 0) + 1}, column ${Number(input.startColumn ?? 0) + 1}:\n${input.cells

			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")}`;
	if (Array.isArray(input.ops)) {
		const shown = input.ops

			.map((value) => {
				const operation = asRecord(value);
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
				const slide = asRecord(operation.slide);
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
			.join("\n");
		return shown;
	}
	const content = asRecord(input.content);
	if (Array.isArray(content?.blocks))
		return content.blocks.map(blockPreview).filter(Boolean).join("\n\n");
	if (Array.isArray(content?.rows))
		return content.rows

			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n");
	if (Array.isArray(content?.slides))
		return content.slides

			.map((slide) => {
				const value = asRecord(slide);
				return [
					value?.title,
					...(Array.isArray(value?.bullets) ? value.bullets : []),
					value?.notes,
				]
					.filter((item) => typeof item === "string")
					.join("\n");
			})
			.filter(Boolean)
			.join("\n");
	// A new app: what it is for, the workspace files it may read, then the
	// files it starts with. An existing app asking to read files names them.
	const mayRead = Array.isArray(input.mayRead)
		? input.mayRead.filter((title) => typeof title === "string")
		: [];
	const reads = mayRead.length ? `May read: ${mayRead.join(", ")}` : "";
	const files = asRecord(input.files);
	if (files)
		return [
			typeof input.description === "string" ? input.description : "",
			reads,
			`Files: ${Object.keys(files).join(", ")}`,
		]
			.filter(Boolean)
			.join("\n\n");
	if (reads) return reads;
	if (typeof input.description === "string") return input.description;
	return "";
}
