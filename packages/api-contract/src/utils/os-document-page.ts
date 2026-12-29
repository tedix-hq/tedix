import type { OsDocumentAppearance } from "../schemas/os-output-document";

/** Text as the inside of a double-quoted CSS string. */
function cssString(value: string): string {
	return value.replace(
		/[^A-Za-z0-9 .,;:|·()@/+\-–—äöüÄÖÜßáéíóúñÁÉÍÓÚÑ]/gu,
		(character) => `\\${character.codePointAt(0)?.toString(16)} `,
	);
}

/** The page footer and page number, for browser print and the PDF export. */
export function documentPageCss(
	appearance: Pick<OsDocumentAppearance, "footer" | "pageNumbers"> | undefined,
	fontFamily: string,
): string {
	const style = `font:8pt ${fontFamily};color:#787774`;
	const { footer, pageNumbers } = appearance ?? {};
	return [
		footer
			? `@page{@bottom-center{content:"${cssString(footer)}";${style}}}@page:first{@bottom-center{content:none}}`
			: "",
		pageNumbers ? `@page{@bottom-right{content:counter(page);${style}}}` : "",
	].join("");
}
