/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages, type TerminalImagesOptions } from "@oh-my-pi/pi-tui/driver/images/store";
import { mathEngineLoading } from "@oh-my-pi/pi-tui/math/math-images";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { markdownLook, setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

import { PNG_1PX, terminalCapabilities } from "./helpers/Utui1";

const theme = loadThemeSync("dark");

function store(options: Partial<TerminalImagesOptions> = {}) {
	const caps = signal(
		terminalCapabilities({ images: "kitty", kittyKeyboard: true, hyperlinks: false, cell: { w: 10, h: 20 } }),
	);
	const images = new TerminalImages({ capabilities: caps, placeholders: () => true, ...options });
	return { images, seam: driverImages(images, caps) };
}

function one(jsx: JSXNode): UiNode {
	if (!isUiNode(jsx)) throw new Error("expected one node");
	return jsx;
}

/** Paint `text` until MathJax has loaded and every formula's pixels are in: the rows as they finally look. */
async function paintTypeset(text: string, width: number): Promise<readonly string[]> {
	const { images, seam } = store();
	const env = staticEnvironment(theme, { images: seam });
	const node = one(<md text={text} />);
	const paint = () => createRoot(dispose => [paintNode(env, node, width).rows, dispose] as const);
	let [rows, dispose] = paint();
	while (mathEngineLoading()) await Bun.sleep(5);
	dispose();
	[rows, dispose] = paint();
	await images.whenEncoded();
	dispose();
	[rows, dispose] = paint();
	dispose();
	return rows;
}

describe("typeset math", () => {
	const look = markdownLook();
	afterEach(() => setMarkdownLook(look));

	test("a tall inline formula grows its row into the image's rows, keeping the quote border unbroken", async () => {
		const rows = await paintTypeset(String.raw`> the ratio $\frac{a+b}{c}$ is here`, 60);
		// The fraction needs rows above or below the text row: one source line becomes several rows.
		expect(rows.length).toBeGreaterThan(1);
		const plain = rows.map(stripEscapes);
		const textRow = plain.findIndex(row => row.includes("the ratio"));
		expect(plain[textRow]).toContain("is here");
		const formulaColumn = (row: string) => visibleWidth(row.slice(0, row.indexOf(KITTY_PLACEHOLDER)));
		for (const row of plain) {
			expect(visibleWidth(row)).toBe(60);
			// Every row carries the formula's cells in the same columns, and the quote border.
			expect(row).toContain(KITTY_PLACEHOLDER);
			expect(formulaColumn(row)).toBe(formulaColumn(plain[textRow]!));
			expect(row.trimStart().startsWith("▏")).toBe(true);
		}
	});

	test("with the look's math off, formulas stay Unicode", async () => {
		setMarkdownLook({ ...look, math: false });
		const rows = await paintTypeset(String.raw`area $\pi r^2$ grows`, 40);
		expect(rows.join("")).not.toContain(KITTY_PLACEHOLDER);
		expect(stripEscapes(rows.join(""))).toContain("r²");
	});
});

describe("pinned images", () => {
	test("take no budget slot: the other images stay drawn", () => {
		createRoot(dispose => {
			const { images } = store({ budget: 1 });
			const png = (key: string) => ({ key, data: PNG_1PX, mime: "image/png", widthPx: 10, heightPx: 20 });
			images.rows(png("formula"), { fallback: "f", cells: true, pinned: true });
			images.rows(png("picture"), { fallback: "p", cells: true });
			images.rows(png("newer formula"), { fallback: "g", cells: true, pinned: true });
			images.settle();
			// Unpinned, the picture would be the second newest of three under a budget of one: demoted.
			expect(images.rows(png("picture"), { fallback: "p", cells: true }).state).toBe("image");
			expect(images.rows(png("formula"), { fallback: "f", cells: true, pinned: true }).state).toBe("image");
			dispose();
		});
	});
});
