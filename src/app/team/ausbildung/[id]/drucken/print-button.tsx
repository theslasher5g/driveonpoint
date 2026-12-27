"use client";

export function PrintButton() {
  return (
    <button type="button" className="btn btn-primary py-2.5 px-4" onClick={() => window.print()}>
      Drucken oder als PDF sichern
    </button>
  );
}
