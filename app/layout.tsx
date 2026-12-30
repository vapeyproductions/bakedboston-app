import type { Metadata } from "next";
import "leaflet/dist/leaflet.css";
import "./globals.css";
import "./plain-site.css";
import "./brand-overrides.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://www.baked-boston.com"),
  title: "BakedBoston — Surplus food. Smarter routes.",
  description: "A carbon-aware food rescue route optimizer connecting bakery surplus, neighborhood pantries, and volunteer drivers.",
  icons: {
    icon: "/bakedboston-classic-mark.png",
    shortcut: "/bakedboston-classic-mark.png",
  },
  openGraph: {
    title: "BakedBoston — Surplus food. Smarter routes.",
    description: "Sustainable food rescue logistics, powered by community.",
    images: ["/og.png"],
  },
  twitter: {
    card: "summary_large_image",
    title: "BakedBoston",
    description: "Surplus food. Smarter routes. Stronger communities.",
    images: ["/og.png"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
