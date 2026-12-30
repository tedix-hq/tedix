import { execFile } from "node:child_process";

// Only the person's request supplies a destination. Screen content is data.
export function transferRequest(task: string) {
	return (
		/\b(?:copy|transfer|transcribe|paste|type|put|insert|write)\b/i.test(
			task,
		) &&
		/\b(?:sentence|line|phrase|paragraph|text|verbatim)\b/i.test(task) &&
		/\b(?:open|switch to|into|to|in|from|paste)\b/i.test(task) &&
		/\b(?:copy|transfer|transcribe|paste|that|this|visible|selected|verbatim|exact|from|read|on screen)\b/i.test(
			task,
		) &&
		!/\b(?:summary|summari[sz]e|paraphrase|translate)\b/i.test(task) &&
		!/^(?:please )?type (?:exactly )?["“']/i.test(task.trim())
	);
}

function destination(task: string, app: string) {
	const key = app.toLowerCase();
	return [...task.matchAll(/\b(?:open|switch to|into|to|in)\s+/gi)].find(
		(match) => {
			const rest = task.slice(match.index + match[0].length).toLowerCase();
			return (
				rest.startsWith(key) &&
				/^(?:$|[.,!]|\s+(?:and|then|once|without|in|at)\b)/.test(
					rest.slice(key.length),
				)
			);
		},
	);
}

export function transferTarget(task: string, apps: string[]) {
	const names = apps.filter((name) => destination(task, name));
	if (
		/\bor\b/i.test(task) ||
		names.length !== 1 ||
		!names[0] ||
		/\b(?:never|don['’]t|do not)\s+(?:open|switch|type|copy|paste|write|insert|put)\b/i.test(
			task,
		)
	)
		return;
	const file = task.match(
		/\b(?:into|in|to) (?:the )?(?:empty )?([\w-]+\.[\w-]+)\b/i,
	)?.[1];
	return { app: names[0], file };
}

// A small vision model may echo a multi-step command. Ask it only about
// the source, without naming the destination or suggesting the answer.
export function sourceQuestion(task: string, app: string) {
	const source = task
		.slice(0, destination(task, app)?.index)
		.trim()
		.replace(
			/^(?:please )?(?:read|copy|transfer|transcribe) (?:the |this |that )?(?:exact )?/i,
			"",
		)
		.replace(/(?:\s+(?:and|then))*[.,;]?$/i, "")
		.replace(/ (?:on this page|on (?:this|the) screen)$/i, "")
		.trim();
	if (!source) return;
	return `What is the exact ${source} in this picture? Return only the ${/\bsentence\b/i.test(source) ? "sentence" : "text"}, including punctuation. Do not act.`;
}

// A complete, independently recognized line must agree byte for byte with
// the read-only answer. A repeated or ambiguous match is not a selection.
export function verifiedLine(
	task: string,
	answer: string | undefined,
	lines: [string, number][],
) {
	if (!answer?.startsWith("done: ")) return;
	const text = answer.slice(6);
	const anchor = task
		.match(
			/\b(?:about|beginning with|starting with|containing)\s+([\p{L}\p{N}-]+)/iu,
		)?.[1]
		?.toLowerCase();
	const candidates = lines.filter(([line]) =>
		anchor
			? line
					.toLowerCase()
					.split(/[^\p{L}\p{N}-]+/u)
					.includes(anchor)
			: /\bsentence\b/i.test(task)
				? /[.!?]$/.test(line)
				: true,
	);
	if (
		candidates.length !== 1 ||
		!candidates[0] ||
		candidates[0][1] < 0.9 ||
		candidates[0][0] !== text ||
		!text.trim() ||
		text.length >= 300 ||
		/[\p{Cc}\p{Bidi_Control}]/u.test(text)
	)
		return;
	return text;
}

// The picture travels only through stdin, never argv, a file or the clipboard.
const recognize = `
ObjC.import("Vision");
const data=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const req=$.VNRecognizeTextRequest.alloc.init;
req.usesLanguageCorrection=false;
const handler=$.VNImageRequestHandler.alloc.initWithDataOptions(data,$.NSDictionary.dictionary);
if (!handler.performRequestsError($.NSArray.arrayWithObject(req),null)) throw Error("Recognition failed");
JSON.stringify(ObjC.unwrap(req.results).map(r=>{const c=r.topCandidates(1).firstObject; return [ObjC.unwrap(c.string),c.confidence]}))
`;
export function readLines(image: Buffer, signal: AbortSignal) {
	return new Promise<[string, number][]>((resolve) => {
		const child = execFile(
			"/usr/bin/osascript",
			["-l", "JavaScript", "-e", recognize],
			{ signal, timeout: 10000 },
			(error, out) => {
				if (error) return resolve([]);
				try {
					resolve(JSON.parse(out));
				} catch {
					resolve([]);
				}
			},
		);
		child.stdin?.on("error", () => {}).end(image);
	});
}
