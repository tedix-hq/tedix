export function renderRangeNotSatisfiable(size: number) {
	return new Response(null, {
		status: 416,
		headers: { "Content-Range": `bytes */${size}` },
	});
}

export function renderResponse(object: R2ObjectBody, range?: R2Range) {
	const headers = new Headers({
		"Accept-Ranges": "bytes",
		"Cache-Control": "private, max-age=300",
		"Content-Disposition": "inline",
		"Content-Type": "video/mp4",
	});
	if (!range) {
		headers.set("Content-Length", String(object.size));
		return new Response(object.body, { headers });
	}
	const offset =
		"suffix" in range
			? object.size - Math.min(range.suffix, object.size)
			: (range.offset ?? 0);
	if (offset >= object.size) return renderRangeNotSatisfiable(object.size);
	const length =
		("length" in range ? range.length : undefined) ?? object.size - offset;
	headers.set("Content-Length", String(length));
	headers.set(
		"Content-Range",
		`bytes ${offset}-${offset + length - 1}/${object.size}`,
	);
	return new Response(object.body, { status: 206, headers });
}

const exportContentTypes = {
	pdf: "application/pdf",
	png: "image/png",
	md: "text/markdown; charset=utf-8",
	html: "text/html; charset=utf-8",
	csv: "text/csv; charset=utf-8",
	zip: "application/zip",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;

type ExportFilename = {
	name: string;
	revision: string;
	extension: keyof typeof exportContentTypes;
	withComments?: true;
};

export function parseExportFilename(name: string): ExportFilename | null {
	const review = /^rev-(\d+)-comments-[a-f0-9-]{36}\.(docx|xlsx)$/.exec(name);
	if (review)
		return {
			name,
			revision: review[1]!,
			extension: review[2] as "docx" | "xlsx",
			withComments: true,
		};
	const cleanWord = /^rev-(\d+)-clean\.docx$/.exec(name);
	if (cleanWord) return { name, revision: cleanWord[1]!, extension: "docx" };
	const match =
		/^rev-(\d+)(?:-tab-\d+)?(?:-header)?\.(pdf|png|xlsx|docx|pptx|md|html|csv|zip)$/.exec(
			name,
		);
	if (!match) return null;
	return {
		name,
		revision: match[1]!,
		extension: match[2] as ExportFilename["extension"],
	};
}

export function exportResponse(
	object: R2ObjectBody,
	file: ExportFilename,
	outputTitle: string,
	outputKind: string,
) {
	const { name, revision, extension } = file;
	// Attachments stay inert on the trusted origin. See isAgentAuthoredBytePath
	// in lib/untrusted-origin.ts. The validated export name is the ASCII fallback.
	const inline = extension === "pdf" || extension === "png";
	const title = outputTitle
		.replace(/[\p{Cc}\\/:*?"<>|]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
	// Keep revision details in filenames except for a presentation, which is
	// named after the deck for people who download it.
	const suggestedName =
		outputKind === "presentation"
			? `${title}.${extension}`
			: `${title} (rev ${revision})${file.withComments ? ` with comments.${file.extension}` : name.slice(`rev-${revision}`.length)}`;
	const named = title
		? `; filename*=UTF-8''${encodeURIComponent(suggestedName).replace(
				/['()*]/g,
				(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
			)}`
		: "";
	const disposition = `${inline ? "inline" : "attachment"}; filename="${name}"${named}`;
	return new Response(object.body, {
		headers: {
			"X-Content-Type-Options": "nosniff",
			...(!inline
				? {
						"Content-Security-Policy":
							"sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
					}
				: {}),
			"Content-Type":
				object.httpMetadata?.contentType ?? exportContentTypes[extension],
			"Content-Length": String(object.size),
			"Cache-Control": "private, no-store",
			"Content-Disposition": disposition,
		},
	});
}
