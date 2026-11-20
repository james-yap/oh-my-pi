/**
 * LaTeX typeset by MathJax and drawn inside Markdown text as kitty Unicode
 * placeholder images, so a fraction looks like a fraction instead of `(a+b)/c`.
 *
 * Layout is synchronous and deterministic: a formula's size in cells comes
 * from MathJax's metrics and the cell size alone, so the rows Markdown draws
 * never change once drawn. Only the pixels arrive later: the terminal's image
 * store rasterizes the SVG off the JS thread and keeps settled rows out of
 * history meanwhile. Placeholder cells stay blank until the image is there.
 *
 * Markdown places a formula in two steps. Rendering (a pure function of the
 * source, cached per block) draws a formula as a {@link mathRun}: one
 * private-use marker cell per column, so the wrapper treats it as one
 * unbreakable word of the right width. The `md` painter then turns each row
 * holding runs into the image's rows ({@link expandMathRows}): the row itself
 * keeps the text and the formula's baseline row, and the formula's other rows
 * go above and below it.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { KITTY_PLACEHOLDER_MAX_CELLS } from "../driver/images/kitty";
import { signal } from "../reactive";
import type { PaintImages } from "../term/paint";
import type { Theme } from "../theme/contract";
import { spaces, visibleWidth } from "../text/width";
import type { TexSvg } from "./mathjax-engine";

/**
 * Math em as a share of the cell height. Computer Modern's x-height is small
 * (0.43 em) next to a monospace font's, so a full cell keeps formulas the size
 * of the text around them.
 */
const EM_PER_ROW = 1;
/** Where the text baseline sits in a cell, as a share of its height from the top. */
const BASELINE = 0.78;
/**
 * Smaller scales an inline formula may take to need fewer rows: a superscript
 * that overhangs the row by a little shrinks rather than growing the line.
 */
const INLINE_SHRINK = [0.95, 0.9, 0.85];
/** Smallest scale a display formula may take to fit the width; any narrower stays Unicode. */
const DISPLAY_MIN_SCALE = 0.5;
/** Ignore sub-pixel overhang when counting cells. */
const EPSILON = 0.02;

/** One cell of a formula before expansion (plane 15 private use: never in model text). */
const MARK = "\u{F0000}";
/** A run of {@link MARK} cells: the formula's serial in the foreground color. */
const RUN = /\x1b\[38;2;(\d+);(\d+);(\d+)m((?:\u{F0000})+)\x1b\[39m/uy;
/** Structural glyphs (quote borders, tree guides) continued through a formula's extra rows. */
const GUIDES: Readonly<Record<string, true>> = Object.fromEntries(
	["│", "┃", "║", "╎", "╏", "┆", "┇", "┊", "┋", "▏", "▎", "▍", "▌", "▐", "▕"].map(glyph => [glyph, true]),
);
/** Text that may hold a formula: `$…$`, `\(…\)`, `\[…\]` or a bare environment. */
const MATH_HINT = /\$|\\\(|\\\[|\\begin\{/;

interface Engine {
	texToSvg(tex: string, display: boolean): TexSvg | null;
}

/** What one render typesets with: the terminal's cell size and the prose color. Part of Markdown's cache keys. */
export interface MathTypesetting {
	readonly cellWidth: number;
	readonly cellHeight: number;
	/** `#rrggbb` the glyphs are drawn in. */
	readonly ink: string;
}

/** What a layout depends on; the same inputs always give the same layout and pixels. */
interface MathInputs extends MathTypesetting {
	readonly tex: string;
	readonly display: boolean;
	/** Widest a display formula may be, in columns; 0 for inline. */
	readonly maxColumns: number;
}

interface MathLayout {
	readonly columns: number;
	readonly rows: number;
	/** Row holding the formula's baseline: the row of text it sits in. */
	readonly baselineRow: number;
	/** The formula positioned in its whole-cell box, base64, ready to rasterize. */
	readonly svg: string;
}

let engine: Engine | undefined;
/** `loading` until MathJax has imported, then `ready` or `failed`; painters read it to repaint once ready. */
const engineState = signal<"idle" | "loading" | "ready" | "failed">("idle");

const layouts = new LRUCache<string, { layout: MathLayout | null }>({ max: 2048 });
/** Formulas by serial (the color their marker runs carry) and serials by layout key. */
const formulas = new Map<number, { key: string; inputs: MathInputs }>();
const serials = new Map<string, number>();
/** Serials fit the 24 bits of a truecolor foreground; 0 is never used. */
const MAX_SERIAL = 0xff_ffff;

function loadEngine(): void {
	if (engineState.peek() !== "idle") return;
	engineState.set("loading");
	// MathJax costs tens of milliseconds to import: only sessions that draw math pay it.
	import("./mathjax-engine").then(
		module => {
			engine = module;
			engineState.set("ready");
		},
		(error: unknown) => {
			engineState.set("failed");
			logger.warn("MathJax failed to load; math stays Unicode", { error: String(error) });
		},
	);
}

/**
 * Whether MathJax is still loading (reactive): math drawn meanwhile is Unicode and
 * turns into images once it has, so settled rows must stay out of history.
 */
export function mathEngineLoading(): boolean {
	return engineState() === "loading";
}

/**
 * How `text` typesets its math in a painter now, or `undefined` to draw it as
 * Unicode: the look turns math off, the terminal lacks kitty placeholders, the
 * text holds no formula, or MathJax has not loaded yet (it starts loading, and
 * the painter repaints once it has). Glyphs take the theme color `ink`.
 */
export function mathTypesetting(
	text: string,
	enabled: boolean,
	images: PaintImages | undefined,
	theme: Theme,
	ink = "text",
): MathTypesetting | undefined {
	if (!enabled || !images?.placeholders?.() || !MATH_HINT.test(text)) return undefined;
	if (engineState() !== "ready") {
		loadEngine();
		return undefined;
	}
	const cell = images.cell();
	return { cellWidth: cell.w, cellHeight: cell.h, ink: inkOf(theme, ink) };
}

/** The cache key part of a typesetting ("" for Unicode math). */
export function mathTypesettingKey(typeset: MathTypesetting | undefined): string {
	return typeset ? `${typeset.cellWidth}x${typeset.cellHeight}:${typeset.ink}` : "";
}

/** Hex of theme color `color`, the color formulas are drawn in. */
function inkOf(theme: Theme, color: string): string {
	try {
		const hex = theme.hex(color);
		return /^#[\da-f]{6}$/i.test(hex) ? hex : "#c0c0c0";
	} catch {
		return "#c0c0c0";
	}
}

/**
 * A formula as a run of marker cells for the wrap pipeline, or `undefined` to
 * draw it as Unicode: MathJax rejects it, or it needs more than `maxColumns`
 * columns. A display formula wider than that shrinks to fit when it can.
 */
export function mathRun(
	typeset: MathTypesetting,
	tex: string,
	display: boolean,
	maxColumns: number,
): string | undefined {
	if (maxColumns <= 0 || !engine) return undefined;
	const inputs: MathInputs = { ...typeset, tex, display, maxColumns: display ? maxColumns : 0 };
	const key = `${display ? "D" : "I"}\0${inputs.maxColumns}\0${mathTypesettingKey(typeset)}\0${tex}`;
	const layout = layoutFor(key, inputs);
	if (!layout || layout.columns > maxColumns) return undefined;
	const serial = serialOf(key, inputs);
	if (serial === undefined) return undefined;
	return `${foreground(serial)}${MARK.repeat(layout.columns)}\x1b[39m`;
}

function serialOf(key: string, inputs: MathInputs): number | undefined {
	let serial = serials.get(key);
	if (serial !== undefined) return serial;
	if (formulas.size >= MAX_SERIAL) return undefined;
	serial = formulas.size + 1;
	serials.set(key, serial);
	formulas.set(serial, { key, inputs });
	return serial;
}

/** Whether `row` holds a formula not yet expanded. */
export function hasMathRun(row: string): boolean {
	return row.includes(MARK);
}

/** Rows of a frame with their formulas expanded, and where the first `stable` rows now end. */
export interface ExpandedMath {
	readonly rows: readonly string[];
	readonly stable: number;
}

/**
 * Turn every row of `rows` (finished rows, `width` cells wide) holding formula
 * runs into the rows the formulas' images span; the first `stable` rows map to
 * the rows returned in `stable`. Must run inside a painter: the images stay
 * referenced while its block is cached.
 */
export function expandMathRows(
	rows: readonly string[],
	stable: number,
	width: number,
	images: PaintImages,
): ExpandedMath {
	let out: string[] | undefined;
	let mappedStable = stable;
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]!;
		const expanded = row.includes(MARK) ? expandRow(row, width, images) : undefined;
		if (!expanded) {
			out?.push(row);
			continue;
		}
		out ??= rows.slice(0, i);
		for (const line of expanded) out.push(line);
		if (i < stable) mappedStable += expanded.length - 1;
	}
	return out ? { rows: out, stable: mappedStable } : { rows, stable };
}

/** One formula run in a row: where it is and the rows its image draws. */
interface PlacedRun {
	readonly start: number;
	readonly end: number;
	readonly column: number;
	readonly columns: number;
	/** The image rows, each `columns` cells; undefined: the run is blank (split by the wrapper, or unknown). */
	readonly image: readonly string[] | undefined;
	readonly baselineRow: number;
}

/** The rows a row holding formula runs grows into. Extra rows are blank but for the formulas and guides. */
function expandRow(line: string, width: number, images: PaintImages): string[] | undefined {
	const runs: PlacedRun[] = [];
	const guides: { column: number; glyph: string; style: string }[] = [];
	let column = 0;
	let style = "";
	let index = 0;
	while (index < line.length) {
		if (line.charCodeAt(index) === 0x1b) {
			RUN.lastIndex = index;
			const match = RUN.exec(line);
			if (match) {
				const serial = (Number(match[1]) << 16) | (Number(match[2]) << 8) | Number(match[3]);
				// Each marker is one astral code point: two UTF-16 units, one column.
				const cells = match[4]!.length / 2;
				runs.push({ start: index, end: RUN.lastIndex, column, columns: cells, ...imageOf(serial, cells, images) });
				column += cells;
				index = RUN.lastIndex;
				continue;
			}
			const end = escapeEnd(line, index);
			if (line.charCodeAt(index + 1) === 0x5b && line.charCodeAt(end - 1) === 0x6d) {
				const sequence = line.slice(index, end);
				style = sequence === "\x1b[0m" || sequence === "\x1b[m" ? "" : style + sequence;
			}
			index = end;
			continue;
		}
		const char = String.fromCodePoint(line.codePointAt(index)!);
		if (GUIDES[char]) guides.push({ column, glyph: char, style });
		column += visibleWidth(char);
		index += char.length;
	}
	if (runs.length === 0) return undefined;

	let above = 0;
	let below = 0;
	let row = "";
	let copied = 0;
	for (const run of runs) {
		row += line.slice(copied, run.start);
		copied = run.end;
		row += run.image?.[run.baselineRow] ?? spaces(run.columns);
		if (!run.image) continue;
		above = Math.max(above, run.baselineRow);
		below = Math.max(below, run.image.length - 1 - run.baselineRow);
	}
	row += line.slice(copied);

	const extra = (offset: number): string => {
		let out = "";
		let at = 0;
		let guide = 0;
		const placeGuidesBefore = (limit: number): void => {
			while (guide < guides.length && guides[guide]!.column < limit) {
				const { column: guideColumn, glyph, style: guideStyle } = guides[guide++]!;
				if (guideColumn < at) continue;
				out += `${spaces(guideColumn - at) + guideStyle + glyph}\x1b[0m`;
				at = guideColumn + 1;
			}
		};
		for (const run of runs) {
			placeGuidesBefore(run.column);
			const imageRow = run.image?.[run.baselineRow + offset];
			if (imageRow === undefined) continue;
			out += spaces(Math.max(0, run.column - at)) + imageRow;
			at = run.column + run.columns;
		}
		placeGuidesBefore(Number.POSITIVE_INFINITY);
		return out + spaces(Math.max(0, width - at));
	};
	const out: string[] = [];
	for (let offset = -above; offset < 0; offset++) out.push(extra(offset));
	out.push(row);
	for (let offset = 1; offset <= below; offset++) out.push(extra(offset));
	return out;
}

/** The image rows of formula `serial` drawn `cells` wide; blank rows while its pixels are not there yet. */
function imageOf(
	serial: number,
	cells: number,
	images: PaintImages,
): { image: readonly string[] | undefined; baselineRow: number } {
	const formula = formulas.get(serial);
	const layout = formula ? layoutFor(formula.key, formula.inputs) : null;
	// A run the wrapper split, or a formula this process never laid out: keep its width.
	if (!formula || !layout || layout.columns !== cells) return { image: undefined, baselineRow: 0 };
	const { inputs } = formula;
	const drawn = images.rows(
		{
			key: `math\0${formula.key}`,
			data: layout.svg,
			mime: "image/svg+xml",
			widthPx: layout.columns * inputs.cellWidth,
			heightPx: layout.rows * inputs.cellHeight,
		},
		{ fallback: "", cells: true, pinned: true },
	);
	const image =
		drawn.state === "image" && drawn.rows.length === layout.rows
			? drawn.rows
			: Array.from({ length: layout.rows }, () => spaces(layout.columns));
	return { image, baselineRow: layout.baselineRow };
}

/** Index just past the escape sequence starting at `index`. */
function escapeEnd(line: string, index: number): number {
	const kind = line.charCodeAt(index + 1);
	if (kind === 0x5b) {
		let at = index + 2;
		while (at < line.length) {
			const code = line.charCodeAt(at++);
			if (code >= 0x40 && code <= 0x7e) break;
		}
		return at;
	}
	// OSC ends at BEL or ST; APC, DCS, PM and SOS at ST.
	if (kind === 0x5d || kind === 0x5f || kind === 0x50 || kind === 0x5e || kind === 0x58) {
		for (let at = index + 2; at < line.length; at++) {
			const code = line.charCodeAt(at);
			if (code === 0x07 && kind === 0x5d) return at + 1;
			if (code === 0x1b && line.charCodeAt(at + 1) === 0x5c) return at + 2;
		}
		return line.length;
	}
	return Math.min(line.length, index + 2);
}

function foreground(serial: number): string {
	return `\x1b[38;2;${(serial >> 16) & 0xff};${(serial >> 8) & 0xff};${serial & 0xff}m`;
}

function layoutFor(key: string, inputs: MathInputs): MathLayout | null {
	const cached = layouts.get(key);
	if (cached) return cached.layout;
	if (!engine) return null;
	const layout = layOut(engine, inputs);
	layouts.set(key, { layout });
	return layout;
}

/**
 * Size the formula in whole cells and place it in that box. Inline formulas
 * put their baseline on the text baseline of their middle row and may shrink a
 * little to need fewer rows; display formulas are centered in their rows and
 * shrink to fit `maxColumns`.
 */
function layOut(mathEngine: Engine, inputs: MathInputs): MathLayout | null {
	const svg = mathEngine.texToSvg(inputs.tex, inputs.display);
	if (!svg) return null;
	const { cellWidth, cellHeight } = inputs;
	const [viewX, viewY, viewWidth, viewHeight] = svg.viewBox;
	const em = EM_PER_ROW * cellHeight;
	const fit = (scale: number) => {
		const unit = (em * scale) / 1000;
		const width = viewWidth * unit;
		const height = viewHeight * unit;
		const ascent = -viewY * unit;
		const columns = Math.max(1, Math.ceil(width / cellWidth - EPSILON));
		let rows: number;
		let baselineRow: number;
		let top: number;
		if (inputs.display) {
			rows = Math.max(1, Math.ceil(height / cellHeight - EPSILON));
			baselineRow = 0;
			top = (rows * cellHeight - height) / 2;
		} else {
			const baseline = BASELINE * cellHeight;
			const descent = height - ascent;
			baselineRow = Math.max(0, Math.ceil((ascent - baseline) / cellHeight - EPSILON));
			const rowsBelow = Math.max(0, Math.ceil((descent - (cellHeight - baseline)) / cellHeight - EPSILON));
			rows = baselineRow + 1 + rowsBelow;
			top = baselineRow * cellHeight + baseline - ascent;
		}
		return { width, height, columns, rows, baselineRow, top, left: (columns * cellWidth - width) / 2 };
	};
	let box = fit(1);
	if (inputs.display) {
		if (box.columns > inputs.maxColumns) {
			const scale = ((inputs.maxColumns - EPSILON) * cellWidth) / ((viewWidth * em) / 1000);
			if (scale < DISPLAY_MIN_SCALE) return null;
			box = fit(scale);
		}
	} else {
		for (const scale of INLINE_SHRINK) {
			const smaller = fit(scale);
			if (smaller.rows < box.rows) box = smaller;
		}
	}
	if (box.columns > KITTY_PLACEHOLDER_MAX_CELLS || box.rows > KITTY_PLACEHOLDER_MAX_CELLS) return null;
	const widthPx = box.columns * cellWidth;
	const heightPx = box.rows * cellHeight;
	const body = svg.body.replaceAll("currentColor", inputs.ink);
	const document =
		`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}">` +
		`<svg x="${box.left}" y="${box.top}" width="${box.width}" height="${box.height}" viewBox="${viewX} ${viewY} ${viewWidth} ${viewHeight}" overflow="visible">${body}</svg></svg>`;
	return {
		columns: box.columns,
		rows: box.rows,
		baselineRow: box.baselineRow,
		svg: Buffer.from(document).toString("base64"),
	};
}
