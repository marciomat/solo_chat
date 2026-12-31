"use client";

import { JazzProvider } from "jazz-tools/react";
import { ReactNode, useEffect } from "react";
import { AuthScreen } from "@/components/auth/AuthScreen";
import { cleanupLegacyClassicData } from "@/lib/room/cleanup";

function LoadingScreen() {
  return (
    <div className="min-h-[100dvh] flex items-center justify-center p-4">
      <div className="text-center space-y-3">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary mx-auto" />
        <p className="text-muted-foreground">Connecting…</p>
      </div>
    </div>
  );
}

export function SoloJazzProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    void cleanupLegacyClassicData();
    if (typeof navigator !== "undefined" && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => {});
    }
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (url.searchParams.has("room") || url.searchParams.has("new")) {
        url.searchParams.delete("room");
        url.searchParams.delete("new");
        const path = url.pathname === "/chat" ? "/" : url.pathname;
        window.history.replaceState(null, "", `${path}${url.search}${url.hash}`);
      }
    }
  }, []);

  return (
    <JazzProvider
      config={{
        serverUrl: "/jazz",
        client: () => import("jazz-tools/local-first"),
      }}
      signedOut={<AuthScreen />}
      loading={<LoadingScreen />}
      error={({ error, retry }) => (
        <div className="min-h-[100dvh] flex items-center justify-center p-4">
          <div className="text-center space-y-3 max-w-sm">
            <h2 className="text-lg font-semibold">Could not connect</h2>
            <p className="text-sm text-muted-foreground break-words">{error.message}</p>
            <button
              onClick={() => void retry()}
              className="px-4 py-2 rounded-md bg-primary text-primary-foreground"
            >
              Try again
            </button>
          </div>
        </div>
      )}
    >
      {children}
    </JazzProvider>
  );
}
