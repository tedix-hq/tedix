import { OS_EXPORT_IMAGE_PATTERN } from "@tedix/api-contract/utils/os-document-html";
import {
	CONTENTS_PAGE,
	numberContentsPages,
} from "@tedix/api-contract/utils/os-document-pages";

// Restrict browser requests, including redirects, to export assets and fonts.
const OS_EXPORT_REQUEST_PATTERNS = [
	OS_EXPORT_IMAGE_PATTERN,
	"^https://fonts\\.googleapis\\.com/css2\\?",
	"^https://fonts\\.gstatic\\.com/s/[A-Za-z0-9/_.-]+$",
	// Stand-ins for Office fonts such as Calibri come from this address.
	"^https://fonts\\.gstatic\\.com/l/font\\?[A-Za-z0-9=&_.-]+$",
	"^data:image/(?:png|jpeg|gif|webp|svg\\+xml);",
];

export const OS_EXPORT_RESOURCE_WAIT = {
	allowRequestPattern: OS_EXPORT_REQUEST_PATTERNS,
	addScriptTag: [
		{
			content: `(async () => {
  if (document.readyState !== "complete") await new Promise(resolve => window.addEventListener("load", resolve, { once: true }));
  await Promise.all(Array.from(document.querySelectorAll("link[data-export-font-fallback]"), link => {
    if (link.sheet) return;
    return new Promise(resolve => {
      link.addEventListener("load", resolve, { once: true });
      link.addEventListener("error", resolve, { once: true });
      link.href = link.dataset.exportFontFallback;
    });
  }));
  document.body.getBoundingClientRect();
  await Promise.all([
    document.fonts.ready.then(() => {
      if ([...document.fonts].some(font => font.status === "error")) throw new Error("Export font failed");
    }),
    ...Array.from(document.images, image => image.decode())
  ]);
  (${numberContentsPages})([...document.body.querySelectorAll(":scope > :is(header, article)")], document.body.dataset.textWidth || "${CONTENTS_PAGE.width}", document.body.dataset.textHeight || "${CONTENTS_PAGE.height}");
  document.documentElement.dataset.exportReady = "true";
})().catch(() => {});`,
		},
	],
	waitForSelector: {
		selector: 'html[data-export-ready="true"]',
		timeout: 20_000,
	},
};
