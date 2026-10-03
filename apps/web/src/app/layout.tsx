import type { Metadata, Viewport } from "next";
import { AuthProvider } from "@/components/AuthProvider";
import "./globals.css";

export const metadata: Metadata = {
  title: "P2Playr — Offline PC games, streamed to you",
  description: "Find compatible offline PC games on community gaming PCs and play them from your browser.",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "P2Playr", statusBarStyle: "black-translucent" },
  other: { "apple-mobile-web-app-capable": "yes" },
  icons: { icon: "/app-icon.svg", apple: "/app-icon.png" },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><AuthProvider>{children}</AuthProvider></body></html>;
}
