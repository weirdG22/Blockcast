import type { Metadata } from "next";
import { Lexend, Plus_Jakarta_Sans } from "next/font/google";
import { APP_NAME } from "@/lib/brand";
import "./globals.css";

// Self-hosted at build time, so the desktop app needs no network for them.
const jakarta = Plus_Jakarta_Sans({ subsets: ["latin"], weight: ["700", "800"], variable: "--font-jakarta" });
const lexend = Lexend({ subsets: ["latin"], variable: "--font-lexend" });

export const metadata: Metadata = {
  title: APP_NAME,
  description: "Browser-based podcast audio editor with ripple editing, markers, loudness and cleanup tools.",
  icons: { icon: "/logo.svg" },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${jakarta.variable} ${lexend.variable}`}>
      <body>{children}</body>
    </html>
  );
}
