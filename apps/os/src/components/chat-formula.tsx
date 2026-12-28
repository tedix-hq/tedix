import { useEffect, useMemo, useReducer } from "react";
import { CodeInline } from "@/components/kumo/code";

type Katex = (typeof import("katex"))["default"];
let katex: Katex | undefined;

/** A formula of a reply, typeset as MathML; its source until that is loaded. */
export function ChatFormula({
	source,
	display = false,
}: {
	source: string;
	display?: boolean;
}) {
	const [, loaded] = useReducer((count: number) => count + 1, 0);
	useEffect(() => {
		if (katex) return;
		let ended = false;
		import("katex").then(
			(module) => {
				katex = module.default;
				if (!ended) loaded();
			},
			// The source stays readable.
			() => {},
		);
		return () => {
			ended = true;
		};
	}, []);
	const typeset = katex;
	const html = useMemo(() => {
		if (!typeset) return null;
		try {
			// Without `trust`, no command can add a link or HTML of its own.
			return typeset.renderToString(source, {
				displayMode: display,
				output: "mathml",
				strict: "ignore",
				trust: false,
				maxSize: 20,
				maxExpand: 1000,
			});
		} catch {
			return null;
		}
	}, [typeset, source, display]);
	const Tag = display ? "div" : "span";
	return (
		<Tag className={display ? "chat-markdown-formula" : undefined}>
			{html ? (
				<span dangerouslySetInnerHTML={{ __html: html }} />
			) : (
				<CodeInline>{source}</CodeInline>
			)}
		</Tag>
	);
}
