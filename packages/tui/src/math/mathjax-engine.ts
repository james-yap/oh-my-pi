/**
 * LaTeX to SVG through MathJax, loaded on demand by `math-images.ts` (MathJax
 * costs tens of milliseconds to import, which every omp process would pay).
 *
 * Output is self-contained: every glyph is a path, so the SVG rasterizes with
 * no fonts. MathJax v4's New Computer Modern font loads character ranges from
 * separate files on demand; a compiled binary cannot fetch them, so the math
 * ranges are imported here and the loader is made synchronous. A character
 * from a range left out fails the conversion, and the caller draws Unicode.
 */
import { MathJaxNewcmFont } from "@mathjax/mathjax-newcm-font/js/svg.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/accents.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/arrows.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/calligraphic.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/double-struck.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/fraktur.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/marrows.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/math.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/monospace.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/mshapes.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/script.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/shapes.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/symbols.js";
import "@mathjax/mathjax-newcm-font/js/svg/dynamic/variants.js";
import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "@mathjax/src/js/handlers/html.js";
import { TeX } from "@mathjax/src/js/input/tex.js";
import "@mathjax/src/js/input/tex/ams/AmsConfiguration.js";
import "@mathjax/src/js/input/tex/base/BaseConfiguration.js";
import "@mathjax/src/js/input/tex/bbox/BboxConfiguration.js";
import "@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js";
import "@mathjax/src/js/input/tex/braket/BraketConfiguration.js";
import "@mathjax/src/js/input/tex/cancel/CancelConfiguration.js";
import "@mathjax/src/js/input/tex/cases/CasesConfiguration.js";
import "@mathjax/src/js/input/tex/centernot/CenternotConfiguration.js";
import "@mathjax/src/js/input/tex/color/ColorConfiguration.js";
import "@mathjax/src/js/input/tex/enclose/EncloseConfiguration.js";
import "@mathjax/src/js/input/tex/extpfeil/ExtpfeilConfiguration.js";
import "@mathjax/src/js/input/tex/gensymb/GensymbConfiguration.js";
import "@mathjax/src/js/input/tex/mathtools/MathtoolsConfiguration.js";
import "@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js";
import "@mathjax/src/js/input/tex/textmacros/TextMacrosConfiguration.js";
import "@mathjax/src/js/input/tex/upgreek/UpgreekConfiguration.js";
import { mathjax } from "@mathjax/src/js/mathjax.js";
import { SVG } from "@mathjax/src/js/output/svg.js";

const PACKAGES = [
	"base",
	"ams",
	"newcommand",
	"boldsymbol",
	"mathtools",
	"color",
	"cancel",
	"braket",
	"cases",
	"centernot",
	"extpfeil",
	"gensymb",
	"textmacros",
	"upgreek",
	"bbox",
	"enclose",
];

/** One converted formula: the MathJax `<svg>` body and its box in em. */
export interface TexSvg {
	/** Children of MathJax's root `<svg>`, glyphs drawn in `currentColor`. */
	body: string;
	/** The root's `viewBox`, in thousandths of an em; `y` is negative above the baseline. */
	viewBox: readonly [x: number, y: number, width: number, height: number];
}

// Every range above is already registered, so "loading" one is a no-op that
// completes at once; a range not imported marks itself failed instead.
mathjax.asyncLoad = () => undefined;
mathjax.asyncIsSynchronous = true;

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
// One unbroken box per formula: the caller places it as a single image, and wraps text around it itself.
const output = new SVG({ fontCache: "local", fontData: MathJaxNewcmFont, linebreaks: { inline: false } });
const texDocument = mathjax.document("", {
	InputJax: new TeX({
		packages: PACKAGES,
		// Throw instead of typesetting the error message in red: the caller falls back to Unicode.
		formatError: (_jax: unknown, error: unknown) => {
			throw error;
		},
	}),
	OutputJax: output,
});
output.font.loadDynamicFilesSync();

const VIEW_BOX = /viewBox="([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)"/;
/**
 * MathJax's `data-*` annotations: unused by a rasterizer, and `data-latex`
 * carries the source with `<` unescaped, which is not well-formed XML.
 */
const DATA_ATTRIBUTE = / data-[\w-]+="[^"]*"/g;

/** Typeset `tex`; `null` when MathJax rejects it or it needs a glyph range not bundled. */
export function texToSvg(tex: string, display: boolean): TexSvg | null {
	let svg: string;
	try {
		svg = adaptor.innerHTML(texDocument.convert(tex, { display }));
	} catch {
		return null;
	} finally {
		// The document keeps every converted node otherwise.
		texDocument.clear();
	}
	const match = VIEW_BOX.exec(svg);
	const open = svg.indexOf(">");
	const close = svg.lastIndexOf("</svg>");
	// A broken line comes back as several root `<svg>`s joined by `<mjx-break>`; one box or nothing.
	if (!match || !svg.startsWith("<svg") || open < 0 || close <= open || svg.includes("<mjx-break")) return null;
	const viewBox = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
	if (!viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[3] <= 0) return null;
	return { body: svg.slice(open + 1, close).replace(DATA_ATTRIBUTE, ""), viewBox };
}
