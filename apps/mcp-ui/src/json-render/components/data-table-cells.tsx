import { isRecord } from "@tedix/api-contract/utils/is-record";
import { Badge, type BadgeVariant } from "@tedix/widget-ui/badge";
import { createElement, type ReactNode } from "react";
import {
	humanizeTableLabel,
	type NormalizedDataTableColumn,
} from "./data-table-columns";

export function formatCell(
	value: unknown,
	column: NormalizedDataTableColumn,
): ReactNode {
	if (value == null) return "—";
	const format = column.format;

	switch (format) {
		case "currency":
			return typeof value === "number"
				? new Intl.NumberFormat("en-US", {
						style: "currency",
						currency: "USD",
					}).format(value)
				: String(value);
		case "percent":
			return typeof value === "number"
				? `${(value * 100).toFixed(1)}%`
				: String(value);
		case "number":
			return typeof value === "number"
				? new Intl.NumberFormat().format(value)
				: String(value);
		case "date":
			return typeof value === "string" ? formatDate(value) : String(value);
		case "badge":
			return renderBadge(value);
		default:
			if (isStatusColumn(column)) return renderBadge(value);
			return renderTextCell(value);
	}
}

function formatDate(value: string): string {
	// JavaScript reads ISO dates without a time as UTC midnight, so format them
	// in UTC to keep the supplied day. Timestamps stay in the viewer's zone.
	const isCalendarDate = /^\d{4}(-\d{2}){0,2}$/.test(value);
	return new Date(value).toLocaleDateString(
		undefined,
		isCalendarDate ? { timeZone: "UTC" } : undefined,
	);
}

function isStatusColumn(column: NormalizedDataTableColumn): boolean {
	const field = column.field.toLowerCase();
	const header = column.header.toLowerCase();
	return field === "status" || field.endsWith(".status") || header === "status";
}

function renderBadge(value: unknown): ReactNode {
	const label = String(value);
	const normalized = label.toLowerCase();
	let variant: BadgeVariant = "secondary";
	if (
		[
			"active",
			"completed",
			"complete",
			"healthy",
			"ok",
			"ready",
			"running",
			"success",
		].includes(normalized)
	) {
		variant = "success";
	} else if (
		["cancelled", "error", "failed", "inactive", "unhealthy"].includes(
			normalized,
		)
	) {
		variant = "destructive";
	} else if (
		["pending", "queued", "starting", "stopping", "warning"].includes(
			normalized,
		)
	) {
		variant = "warning";
	} else if (["paused", "stopped", "unknown"].includes(normalized)) {
		variant = "outline";
	}
	return (
		<Badge pill title={label} variant={variant}>
			{humanizeTableLabel(label)}
		</Badge>
	);
}

// Saved widget rows can quote whole or clipped model-facing factory run values.
const FACTORY_RUN_FENCE =
	/<<<external_factory_run_(?:error|step)>>>[ \t]*(?:\r?\n)?|(?:\r?\n)?[ \t]*<<<end_external_factory_run_(?:error|step)>>>/g;

function renderTextCell(value: unknown): ReactNode {
	const text = formatTextValue(value).replace(FACTORY_RUN_FENCE, "");
	const { content, label } = renderInlineFormatting(text);
	return (
		<span className="block max-w-[24rem] truncate" title={label}>
			{content}
		</span>
	);
}

function renderInlineFormatting(text: string) {
	// Recognize only attribute-free formatting tokens; all other input stays React text.
	const tokens = text.split(
		/(<\/?(?:strong|b|em|i|u|s|del|code)>|<br\s*\/?>)/gi,
	);
	const root: { tag: string; content: ReactNode[] } = { tag: "", content: [] };
	const stack = [root];
	let label = "";
	for (const [index, token] of tokens.entries()) {
		const current = stack[stack.length - 1]!;
		if (/^<br\s*\/?>$/i.test(token)) {
			current.content.push(<br key={index} />);
			label += "\n";
		} else if (/^<(?:strong|b|em|i|u|s|del|code)>$/i.test(token)) {
			const frame = {
				tag: token.slice(1, -1).toLowerCase(),
				content: [] as ReactNode[],
			};
			current.content.push(frame.content);
			stack.push(frame);
		} else if (
			token.toLowerCase() === `</${current.tag}>` &&
			stack.length > 1
		) {
			stack.pop();
			const parent = stack[stack.length - 1]!;
			parent.content[parent.content.length - 1] = createElement(
				current.tag,
				{ key: index },
				...current.content,
			);
		} else {
			current.content.push(token);
			label += token;
		}
	}
	return { content: root.content, label };
}

function formatTextValue(value: unknown): string {
	if (value == null) return "—";
	if (typeof value === "string") return value;
	if (
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "bigint"
	) {
		return String(value);
	}
	if (Array.isArray(value)) {
		return value.map((item) => formatTextValue(item)).join(", ");
	}
	if (isRecord(value)) {
		const label = firstString(value, [
			"label",
			"name",
			"title",
			"displayName",
			"value",
			"id",
			"key",
		]);
		if (label) return label;
		return JSON.stringify(value);
	}
	return String(value);
}

function firstString(
	record: Record<string, unknown>,
	keys: string[],
): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	return undefined;
}
