"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Hält die Übersicht aktuell: sie bleibt auf dem Telefon oft offen, und
 * "Nächster Termin" stimmt sonst nach der ersten Lektion nicht mehr. Nur,
 * solange die Seite sichtbar ist.
 */
export function AutoRefresh({ seconds = 120 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    let last = Date.now();
    const refresh = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 15_000) return;
      last = Date.now();
      router.refresh();
    };
    const timer = window.setInterval(refresh, seconds * 1000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router, seconds]);
  return null;
}
