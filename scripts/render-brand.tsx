// Renders the favicon set and the link-preview image into app/, from the tokens and the
// committed intro doc. Usage: pnpm tsx scripts/render-brand.tsx
//
// Committed as files rather than rendered per build: they change only when the mark, the
// palette or the pitch does, and Next picks them up by name.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import { LAYER_NAME } from "@/lib/card-text";
import { INTRO_REPO, homeDoc } from "@/lib/home";
import { FONTS } from "@/lib/render/fonts";
import { renderToPng } from "@/lib/render/render";
import { styleDef } from "@/lib/render/styles";
import { SITE_ORIGIN } from "@/lib/site";
import type { Category } from "@/lib/stack-map/types";

const APP = join(process.cwd(), "app");
const CATEGORIES = Object.keys(LAYER_NAME) as Category[];

// The site's layer colours from app/globals.css, light and dark.
const LAYER: Record<"light" | "dark", Record<Category, string>> = {
  light: { frontend: "#2458c4", backend: "#1b7f52", infra: "#9a5f0e", tooling: "#596068" },
  dark: { frontend: "#7faeff", backend: "#5cc896", infra: "#e5ae58", tooling: "#a8aeb5" },
};
const BAND = { surface: "#0e1113", ink: "#dde2dd", muted: "#8b9490", rule: "#242a2b" };

const squares = (fill: (c: Category) => string, cls = false) =>
  CATEGORIES.map((c, i) => {
    const x = (i % 2) * 17 + 1;
    const y = Math.floor(i / 2) * 17 + 1;
    return `<rect x="${x}" y="${y}" width="14" height="14" rx="3"${cls ? ` class="${c}"` : ` fill="${fill(c)}"`}/>`;
  }).join("");

// A tab follows the browser's scheme, so the SVG carries both palettes.
function iconSvg(): string {
  const rules = (t: "light" | "dark") => CATEGORIES.map((c) => `.${c}{fill:${LAYER[t][c]}}`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>${rules("light")}@media (prefers-color-scheme:dark){${rules("dark")}}</style>${squares(() => "", true)}</svg>\n`;
}

const rasterize = (svg: string, width: number) => Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng());

// ICO with PNG entries, which every browser that still asks for /favicon.ico reads.
function ico(pngs: { size: number; data: Buffer }[]): Buffer {
  const header = Buffer.alloc(6 + 16 * pngs.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size % 256, at);
    header.writeUInt8(size % 256, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...pngs.map((p) => p.data)]);
}

function Mark({ size, scheme }: { size: number; scheme: "light" | "dark" }) {
  const cell = (size * 14) / 32;
  const gap = (size * 2) / 32;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", width: size, height: size, gap }}>
      {CATEGORIES.map((c) => (
        <div key={c} style={{ width: cell, height: cell, borderRadius: (size * 3) / 32, backgroundColor: LAYER[scheme][c] }} />
      ))}
    </div>
  );
}

async function preview(): Promise<Buffer> {
  const { element, height } = styleDef("tiles");
  const card = await renderToPng(element({ doc: homeDoc(INTRO_REPO), theme: "dark" }), height);
  const cardWidth = 520;
  const cardHeight = Math.round((card.readUInt32BE(20) / card.readUInt32BE(16)) * cardWidth);
  const extraBold = readFileSync(join(process.cwd(), "public", "fonts", "Archivo-ExtraBold.ttf"));

  const svg = await satori(
    <div style={{ display: "flex", width: 1200, height: 630, backgroundColor: BAND.surface, padding: 72, alignItems: "center", gap: 56 }}>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, height: "100%", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <Mark size={40} scheme="dark" />
          <div style={{ fontFamily: "Archivo", fontWeight: 700, fontSize: 36, color: BAND.ink, letterSpacing: -0.5 }}>stackshot</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div style={{ fontFamily: "Archivo", fontWeight: 800, fontSize: 76, lineHeight: 1, letterSpacing: -2.5, color: BAND.ink }}>
            What’s it built with?
          </div>
          <div style={{ fontFamily: "Archivo", fontWeight: 400, fontSize: 28, lineHeight: 1.35, color: BAND.muted }}>
            Paste any GitHub repo. Get its stack as a card for your README, in light and dark.
          </div>
        </div>
        <div style={{ fontFamily: "Commit Mono", fontWeight: 400, fontSize: 22, color: BAND.muted }}>{new URL(SITE_ORIGIN).host}</div>
      </div>
      {/* Satori takes a plain img; next/image does not exist here. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`data:image/png;base64,${card.toString("base64")}`} width={cardWidth} height={cardHeight} alt="" />
    </div>,
    { width: 1200, height: 630, fonts: [...FONTS, { name: "Archivo", data: extraBold, weight: 800, style: "normal" }] },
  );
  return rasterize(svg, 1200);
}

async function main() {
  const svg = iconSvg();
  writeFileSync(join(APP, "icon.svg"), svg);
  // Light palette for the .ico: it reads on light tabs and still holds on dark ones.
  const flat = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${squares((c) => LAYER.light[c])}</svg>`;
  writeFileSync(join(APP, "favicon.ico"), ico([16, 32, 48].map((size) => ({ size, data: rasterize(flat, size) }))));

  const apple = await satori(
    <div style={{ display: "flex", width: 180, height: 180, backgroundColor: BAND.surface, alignItems: "center", justifyContent: "center" }}>
      <Mark size={104} scheme="dark" />
    </div>,
    { width: 180, height: 180, fonts: FONTS },
  );
  writeFileSync(join(APP, "apple-icon.png"), rasterize(apple, 180));
  writeFileSync(join(APP, "opengraph-image.png"), await preview());
  console.log("icon.svg favicon.ico apple-icon.png opengraph-image.png");
}

main();
