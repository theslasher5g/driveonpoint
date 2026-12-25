"use client";

import { useSearchParams } from "next/navigation";
import { cancelByStaffAction } from "@/app/team/kalender/actions";
import { ActionMenuItem } from "./action-menu";

/**
 * Eine Zeile im Drei-Punkte-Menü eines Termins. Die Rückfrage kommt als
 * einzelner `window.confirm()` statt eines zweiten Klickzustands — die
 * Kundschaft bekommt sonst dieselbe Absagemail wie bei einem verirrten Klick,
 * das Muster ist dasselbe wie beim Löschen eines Mitarbeitenden-Kontos.
 */
export function CancelBookingButton({
  bookingId,
  customerName,
  when,
  hasEmail,
  started,
}: {
  bookingId: string;
  customerName: string | null;
  /** "Montag, 1. März 2027, 14:00 Uhr" */
  when: string;
  hasEmail: boolean;
  /** Schon begonnen: dann geht keine Mail mehr raus. */
  started: boolean;
}) {
  const view = useSearchParams().toString();
  const consequence = started
    ? "Der Termin hat schon begonnen. Er wird ohne Mail an die Kundschaft abgesagt."
    : hasEmail
      ? "Die Kundschaft wird per E-Mail benachrichtigt."
      : "Es ist keine Mailadresse hinterlegt. Bitte ruf die Person an.";

  return (
    <form
      action={cancelByStaffAction}
      onSubmit={(event) => {
        const confirmed = window.confirm(
          `Termin von ${customerName ?? "Kundschaft"} am ${when} wirklich absagen?\n\n${consequence}`,
        );
        if (!confirmed) event.preventDefault();
      }}
    >
      <input type="hidden" name="id" value={bookingId} />
      <input type="hidden" name="ansicht" value={view} />
      <ActionMenuItem type="submit" danger>
        Absagen
      </ActionMenuItem>
    </form>
  );
}
