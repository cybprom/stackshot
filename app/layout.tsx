import { Analytics } from "@vercel/analytics/next";
import type { Metadata } from "next";
import localFont from "next/font/local";
import { SITE_ORIGIN } from "@/lib/site";
import "./globals.css";

// The same two faces the card uses, from the same files, at every weight the card uses:
// the preview draws a Tiles symbol in Archivo 700, and a weight the browser has to
// synthesize is a drift on the default style's most prominent glyph. Commit Mono ships
// 400 and 700 only.
const commitMono = localFont({
  src: [
    { path: "../public/fonts/CommitMono-400-Regular.ttf", weight: "400", style: "normal" },
    { path: "../public/fonts/CommitMono-700-Regular.ttf", weight: "700", style: "normal" },
  ],
  variable: "--font-commit-mono",
  display: "swap",
});

const archivo = localFont({
  src: [
    { path: "../public/fonts/Archivo-Regular.ttf", weight: "400", style: "normal" },
    { path: "../public/fonts/Archivo-SemiBold.ttf", weight: "600", style: "normal" },
    { path: "../public/fonts/Archivo-Bold.ttf", weight: "700", style: "normal" },
    // 800 is the site's headlines and the site's alone — the card never asks for it, and
    // lib/render/fonts.ts carries its own weights. Shipped with the hero that uses it.
    { path: "../public/fonts/Archivo-ExtraBold.ttf", weight: "800", style: "normal" },
  ],
  variable: "--font-archivo",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_ORIGIN),
  title: "Stackshot",
  description: "A designed PNG of a GitHub repo's tech stack, for your README.",
  // The image itself is app/opengraph-image.png, found by name; scripts/render-brand.tsx.
  openGraph: {
    title: "Stackshot: what's it built with?",
    description: "Paste any GitHub repo. Get its stack as a card for your README, in light and dark.",
    siteName: "Stackshot",
    type: "website",
  },
  // Without it X falls back to a small square thumbnail.
  twitter: { card: "summary_large_image" },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${archivo.variable} ${commitMono.variable} antialiased`}>
      <body>
        {children}
        {/* Page views only, cookie-free. Inert until Web Analytics is enabled in Vercel. ADR-0012. */}
        <Analytics />
      </body>
    </html>
  );
}
