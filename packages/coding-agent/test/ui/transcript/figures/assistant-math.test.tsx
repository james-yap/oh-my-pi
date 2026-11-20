/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { mathEngineLoading } from "@oh-my-pi/pi-tui/math/math-images";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../../src/ui/styles/messages";
import { KITTY } from "./harness";

const theme = loadThemeSync("dark");

test("assistant replies typeset their math as kitty placeholder images", async () => {
	const caps = signal(KITTY);
	const images = new TerminalImages({ capabilities: caps, placeholders: () => true });
	const env = staticEnvironment(theme, { images: driverImages(images, caps) });
	const node = (
		<col role="omp.assistant">
			<md key="t0" text={String.raw`Roots: $$x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}$$ done.`} />
		</col>
	) as UiNode;
	const paint = () => createRoot(dispose => [paintNode(env, node, 60).rows, dispose] as const);
	let [rows, dispose] = paint();
	while (mathEngineLoading()) await Bun.sleep(5);
	dispose();
	[rows, dispose] = paint();
	await images.whenEncoded();
	dispose();
	[rows, dispose] = paint();
	dispose();
	const plain = rows.map(stripEscapes);
	// The fraction is an image taller than one row, not the one-line `(-b ± √(b² - 4ac))/(2a)`.
	expect(plain.filter(row => row.includes(KITTY_PLACEHOLDER)).length).toBeGreaterThan(1);
	expect(plain.join("")).not.toContain("(2a)");
});
