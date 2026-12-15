import { externalId } from "./board-reads";

export const prose = (value) =>
	String(value)
		.replace(/\s+/g, " ")
		.replace(/[\\*~`$\[\]<>|^{}]/g, "\\$&");

export function managedBlock(content, boardKey) {
	const start = `TEDIX SYNC BEGIN ${boardKey}`;
	const end = `TEDIX SYNC END ${boardKey}`;
	const a = content.indexOf(start),
		b = content.indexOf(end);
	if (a < 0 && b < 0) return null;
	if (
		a < 0 ||
		b < a ||
		content.indexOf(start, a + start.length) >= 0 ||
		content.indexOf(end, b + end.length) >= 0
	) {
		throw new Error(
			"Managed block markers are ambiguous; preserve the page and request a decision",
		);
	}
	return content.slice(a, b + end.length);
}

export function managedContentUpdates(content, boardKey, replacement) {
	const previous = managedBlock(content, boardKey);
	if (!previous) throw new Error("Managed content is missing");
	// Notion's native mention renderer may return a different URL for the same page.
	const mentions = [...previous.matchAll(/<mention-page url="([^"]+)"\/>/g)];
	const next = replacement.replace(
		/<mention-page url="([^"]+)"\/>/g,
		(tag, url) =>
			mentions.find((m) => externalId(m[1]) === externalId(url))?.[0] || tag,
	);
	const headings = [
		"## Purpose",
		"## Goals",
		"## Latest signals",
		`TEDIX SYNC END ${boardKey}`,
	];
	const sections = (block) => {
		const lines = block.split("\n");
		const indexes = headings.map((heading) => {
			if (lines.filter((line) => line === heading).length !== 1)
				throw new Error("Managed headings are ambiguous; preserve the page");
			return lines.indexOf(heading);
		});
		if (
			lines[0] !== `TEDIX SYNC BEGIN ${boardKey}` ||
			indexes[0] !== 1 ||
			indexes.some(
				(index, i) => index < 0 || (i > 0 && index <= indexes[i - 1]),
			) ||
			indexes[3] !== lines.length - 1
		)
			throw new Error("Managed content structure changed; preserve the page");
		return indexes
			.slice(0, -1)
			.map((index, i) => lines.slice(index + 1, indexes[i + 1]));
	};
	const before = sections(previous),
		after = sections(next),
		updates = [];
	let simulated = content;
	for (let section = 0; section < before.length; section++) {
		const oldLines = before[section],
			newLines = after[section];
		if (!oldLines.length) {
			if (!newLines.length) continue;
			oldLines.push(headings[section]);
			newLines.unshift(headings[section]);
		}
		for (let i = oldLines.length - 1; i >= 0; i--) {
			const oldLine = oldLines[i];
			const newLine =
				i === oldLines.length - 1
					? newLines.slice(i).join("\n")
					: newLines[i] || "";
			if (oldLine === newLine) continue;
			let start = 0,
				end = 0;
			while (
				start < oldLine.length &&
				start < newLine.length &&
				oldLine[start] === newLine[start]
			)
				start++;
			while (
				end < oldLine.length - start &&
				end < newLine.length - start &&
				oldLine[oldLine.length - end - 1] === newLine[newLine.length - end - 1]
			)
				end++;
			let old_str = newLine
				? oldLine.slice(start, oldLine.length - end)
				: `${oldLine}\n`;
			let new_str = newLine.slice(start, newLine.length - end);
			// Prefer plain text anchors: the provider cannot reliably match native mentions.
			if (!old_str || simulated.split(old_str).length !== 2) {
				old_str = oldLine;
				new_str = newLine;
			}
			if (!old_str || simulated.split(old_str).length !== 2)
				throw new Error("Managed edit is not unique; preserve the page");
			updates.push({ old_str, new_str });
			simulated = simulated.replace(old_str, new_str);
		}
	}
	if (simulated !== content.replace(previous, next) || updates.length > 100)
		throw new Error("Managed edit plan does not preserve the surrounding page");
	return updates;
}

export function managedPurposeMatches(content, boardKey, purpose) {
	const section = managedBlock(content, boardKey)?.match(
		/\n## Purpose\n([\s\S]*?)\n## Goals(?:\n|$)/,
	)?.[1];
	if (!section) return false;
	const plain = (text) =>
		text
			.replace(/\\([\\*~`$\[\]<>|^{}])/g, "$1")
			.replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/g, "$1")
			.replace(/\s+/g, " ")
			.trim();
	return plain(section) === plain(prose(purpose));
}
