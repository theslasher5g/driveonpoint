"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";

/** Abstand zum Knopf und zum Rand des Fensters. */
const GAP = 8;

/**
 * Das Drei-Punkte-Menü für Aktionen an einer Zeile oder Karte — Passwort
 * zurücksetzen, Zugang abschalten, Termin verschieben und Ähnliches. Bündelt
 * mehrere gleichrangige, selten gebrauchte Aktionen hinter einem Knopf statt
 * sie als Reihe von Textlinks auszubreiten, die bei jeder Zeile neu gelesen
 * werden müssen.
 */
export function ActionMenu({
  label = "Aktionen",
  align = "right",
  children,
}: {
  label?: string;
  align?: "left" | "right";
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);

  // Am Fenster ausgerichtet statt am Knopf: die Wochenansicht scrollt
  // seitlich und schnitt das Menü der Montagskarten am Rand ab. So bleibt es
  // ganz sichtbar, auch wenn neben oder unter dem Knopf kein Platz ist.
  useLayoutEffect(() => {
    const button = rootRef.current?.getBoundingClientRect();
    const menu = menuRef.current;
    if (!open || !button || !menu) return;
    const { offsetWidth: width, offsetHeight: height } = menu;
    const maxLeft = document.documentElement.clientWidth - width - GAP;
    const left = align === "right" ? button.right - width : button.left;
    const below = button.bottom + GAP;
    const fitsBelow = below + height + GAP <= window.innerHeight;
    setPlace({
      left: Math.max(GAP, Math.min(left, maxLeft)),
      top: fitsBelow ? below : Math.max(GAP, button.top - GAP - height),
    });
  }, [open, align]);

  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }

    // Das Menü steht fest im Fenster und bliebe beim Scrollen stehen,
    // während die Karte darunter wegwandert.
    const close = () => setOpen(false);

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", close, { capture: true, passive: true });
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, { capture: true });
      window.removeEventListener("resize", close);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="grid place-items-center w-8 h-8 rounded-full text-slate hover:bg-concrete-dim hover:text-deep transition-colors"
      >
        <span className="sr-only">{label}</span>
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle cx="9" cy="3.5" r="1.6" fill="currentColor" />
          <circle cx="9" cy="9" r="1.6" fill="currentColor" />
          <circle cx="9" cy="14.5" r="1.6" fill="currentColor" />
        </svg>
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          onClick={() => {
            // Erst nach dem aktuellen Klick schliessen: ein Submit-Knopf
            // löst beim Klicken selbst noch das Absenden des umgebenden
            // Formulars aus — würde das Menü synchron schliessen, verliert
            // React den Knopf aus dem DOM, bevor der Browser das Formular
            // überhaupt abschickt, und die Aktion verpufft stillschweigend.
            window.setTimeout(() => setOpen(false), 0);
          }}
          style={place ?? { left: 0, top: 0, visibility: "hidden" }}
          className="glass fixed z-30 min-w-[13rem] max-w-[calc(100vw-1rem)] rounded-[var(--radius-control)] p-1.5"
        >
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * Eine Zeile im Menü — als Knopf für einen sofortigen Klick, als Submit
 * innerhalb eines eigenen `<form>` für eine Server-Aktion, oder als Link für
 * eine Aktion auf einer eigenen Seite (z. B. „Verschieben“). `danger`
 * markiert zerstörerische Aktionen (löschen, abschalten, absagen) in Rot.
 */
export function ActionMenuItem({
  children,
  href,
  onClick,
  danger,
  type = "button",
  disabled,
}: {
  children: React.ReactNode;
  href?: string;
  onClick?: () => void;
  danger?: boolean;
  type?: "button" | "submit";
  disabled?: boolean;
}) {
  const className = `block w-full text-left px-3 py-2 rounded-[calc(var(--radius-control)-6px)] text-fine font-semibold transition-colors disabled:opacity-50 ${
    danger ? "text-danger hover:bg-danger-tint" : "text-deep hover:bg-deep/6"
  }`;

  // Kein <Link>: der Router soll sms: und tel: gar nicht erst anfassen.
  if (href && /^(sms|tel):/.test(href)) {
    return (
      <a href={href} onClick={onClick} className={className}>
        {children}
      </a>
    );
  }

  if (href) {
    return (
      <Link href={href} onClick={onClick} className={className}>
        {children}
      </Link>
    );
  }

  return (
    <button type={type} onClick={onClick} disabled={disabled} className={className}>
      {children}
    </button>
  );
}
