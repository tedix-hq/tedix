import type { OsDocumentLook } from "@tedix/api-contract/schemas/os-output-document";
import { lookFooter } from "@tedix/api-contract/utils/os-document-look";
import { useEffect } from "react";
import { safeImageSource } from "@/lib/output-models";
import { ensureSlideFontLoaded } from "@/lib/slide-fonts";

/** Load the faces a look names, unless the browser already has them. */
export function useDocumentLookFonts(look: OsDocumentLook | undefined) {
	const font = look?.font;
	const headingFont = look?.headingFont;
	useEffect(() => {
		ensureSlideFontLoaded(font);
		ensureSlideFontLoaded(headingFont);
	}, [font, headingFont]);
}

/** The top of a company's first page. `logo` is a picture that can be shown. */
export function DocumentLetterhead({
	look,
	logo,
}: {
	look: OsDocumentLook | undefined;
	logo?: string;
}) {
	const address = look?.letterhead?.trim();
	const picture = look?.logo;
	const src = safeImageSource(logo);
	if (!picture && !address) return null;
	return (
		<header className="doc-letterhead" data-logo={picture?.position ?? "none"}>
			{picture && src ? (
				<img src={src} alt="" style={{ width: picture.width }} />
			) : null}
			{address ? <div>{address}</div> : null}
		</header>
	);
}

/** On a screen the footer stands under the text; on paper, in the margin. */
export function DocumentLetterFooter({
	look,
}: {
	look: OsDocumentLook | undefined;
}) {
	const columns = lookFooter(look);
	return columns.length ? (
		<footer
			className="doc-letterfoot"
			style={{ borderColor: look?.accentColor }}
		>
			{columns.map((text, index) => (
				<div key={index}>{text}</div>
			))}
		</footer>
	) : null;
}
