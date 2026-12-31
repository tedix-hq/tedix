import {
	attr,
	childElements,
	firstChild,
	firstDescendant,
	localName,
	xmlText,
	type XmlElement,
} from "./office-xml";

/** A lone letter or a number needs no brackets inside a larger expression. */
const single = (text: string) => /^(?:\p{L}|[\p{N}.,]+)$/u.test(text);
const group = (text: string) => (single(text) ? text : `(${text})`);

function setting(element: XmlElement, name: string, fallback: string) {
	const properties = childElements(element).find((child) =>
		localName(child.name).endsWith("Pr"),
	);
	const value = properties && firstChild(properties, name);
	return value ? (attr(value, "val") ?? "") : fallback;
}

/** An Office equation on one line, so that 4650 over 24 reads 4650/24. */
function equationText(element: XmlElement): string {
	const part = (name: string) => {
		const child = firstChild(element, name);
		return child ? equationText(child) : "";
	};
	const all = (name: string) => childElements(element, name).map(equationText);
	switch (localName(element.name)) {
		case "r":
			return childElements(element, "t").map(xmlText).join("");
		case "f":
			return `${group(part("num"))}/${group(part("den"))}`;
		case "sSup":
			return `${group(part("e"))}^${group(part("sup"))}`;
		case "sSub":
			return `${group(part("e"))}_${group(part("sub"))}`;
		case "sSubSup":
			return `${group(part("e"))}_${group(part("sub"))}^${group(part("sup"))}`;
		case "sPre":
			return `_${group(part("sub"))}^${group(part("sup"))}${group(part("e"))}`;
		case "rad": {
			const degree = part("deg");
			return `${degree ? `root ${group(degree)} of ` : "√"}(${part("e")})`;
		}
		case "nary": {
			const [from, to] = [part("sub"), part("sup")];
			return `${setting(element, "chr", "∫")}${from ? `_${group(from)}` : ""}${
				to ? `^${group(to)}` : ""
			} ${part("e")}`;
		}
		case "d":
			return `${setting(element, "begChr", "(")}${all("e").join(
				setting(element, "sepChr", "|"),
			)}${setting(element, "endChr", ")")}`;
		case "func":
			return `${part("fName")}(${part("e")})`;
		case "limLow":
			return `${part("e")}_${group(part("lim"))}`;
		case "limUpp":
			return `${part("e")}^${group(part("lim"))}`;
		case "m":
			return `[${all("mr").join("; ")}]`;
		case "mr":
			return all("e").join(", ");
		case "eqArr":
			return all("e").join("; ");
	}
	let text = "";
	let fraction = false;
	for (const child of childElements(element)) {
		const kind = localName(child.name);
		if (kind.endsWith("Pr")) continue;
		const next = equationText(child);
		if (!next) continue;
		// 2 and a half must not become 21/2, nor a half times x become 1/2x.
		const joins = /[\p{L}\p{N})]$/u.test(text) && /^[\p{L}\p{N}(]/u.test(next);
		if (joins && (fraction || kind === "f")) text += " ";
		text += next;
		fraction = kind === "f";
	}
	return text;
}

/**
 * The same file part with every equation as ordinary text. Its numbers would
 * otherwise run together, or the text box around it would be read from the
 * picture Office keeps for older versions.
 */
export function plainEquations(root: XmlElement) {
	let count = 0;
	const visit = (element: XmlElement): XmlElement => ({
		...element,
		children: element.children.flatMap<XmlElement | string>((child) => {
			if (typeof child === "string") return [child];
			const name = localName(child.name);
			if (name === "oMath") {
				count++;
				return [
					{
						name: "r",
						attrs: {},
						children: [
							{ name: "t", attrs: {}, children: [equationText(child)] },
						],
					},
				];
			}
			const choice =
				name === "AlternateContent" ? firstChild(child, "Choice") : undefined;
			if (choice && firstDescendant(choice, "oMath"))
				return visit(choice).children;
			const next = visit(child);
			// PowerPoint and display equations wrap the text in one more element.
			return name === "oMathPara" ||
				(name === "m" && firstDescendant(child, "oMath"))
				? next.children.filter(
						(part) =>
							typeof part !== "string" && !localName(part.name).endsWith("Pr"),
					)
				: [next];
		}),
	});
	return { root: visit(root), count };
}
