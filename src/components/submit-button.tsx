"use client";

import { useFormStatus } from "react-dom";

/**
 * Absende-Knopf für Formulare ohne eigenen Zustand. Gesperrt, solange die
 * Anfrage läuft: ein zweiter Tipp auf "absagen" fände den Termin schon
 * abgesagt vor und zeigte statt des Erfolgs einen ungültigen Link.
 */
export function SubmitButton({ children, pendingLabel }: { children: React.ReactNode; pendingLabel: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="btn btn-primary" disabled={pending}>
      {pending ? pendingLabel : children}
    </button>
  );
}
