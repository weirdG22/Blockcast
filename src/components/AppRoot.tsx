"use client";
import dynamic from "next/dynamic";

// The editor depends on browser-only APIs (Web Audio, OPFS, Workers), so skip server rendering.
const App = dynamic(() => import("./App"), {
  ssr: false,
  loading: () => <div className="flex h-screen items-center justify-center text-muted">Loading editor…</div>,
});

export default function AppRoot() {
  return <App />;
}
