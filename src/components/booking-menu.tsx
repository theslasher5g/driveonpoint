"use client";

import { requestReviewAction, toggleNoShowAction } from "@/app/team/kalender/actions";
import { ActionMenu, ActionMenuItem } from "./action-menu";
import { CancelBookingButton } from "./cancel-booking-button";

export type BookingMenuData = {
  id: string;
  customerName: string | null;
  /** Beginn mit Datum, für die Rückfrage beim Absagen. */
  when: string;
  hasEmail: boolean;
  started: boolean;
  /** Darf verschieben und absagen. */
  manages: boolean;
  /** Begonnen und darf markiert werden: "offen" oder schon "markiert"; sonst null. */
  noShow: "offen" | "markiert" | null;
  review: boolean;
  payment: boolean;
  /** Ausbildungskarte öffnen oder anlegen. */
  card: boolean;
  /** Link für die SMS "Ich komme später"; nur am selben Tag. */
  late: string | null;
};

/** Alles, was mit einem einzelnen Termin oder einer Kursanmeldung geht. */
export function BookingMenu({ data, align }: { data: BookingMenuData; align?: "left" | "right" }) {
  const { id, manages, started } = data;
  if (!manages && !data.noShow && !data.review && !data.payment && !data.card && !data.late) return null;
  return (
    <ActionMenu label={`Termin von ${data.customerName ?? "Kundschaft"} verwalten`} align={align}>
      {data.late && <ActionMenuItem href={data.late}>SMS: 10 Minuten später</ActionMenuItem>}
      {data.noShow && (
        <form action={toggleNoShowAction}>
          <input type="hidden" name="id" value={id} />
          <ActionMenuItem type="submit">
            {data.noShow === "markiert" ? "Doch erschienen" : "Nicht erschienen"}
          </ActionMenuItem>
        </form>
      )}
      {data.card && <ActionMenuItem href={`/team/ausbildung/neu?termin=${id}`}>Ausbildungskarte</ActionMenuItem>}
      {data.payment && <ActionMenuItem href={`/team/kalender/zahlung?id=${id}`}>Zahlung</ActionMenuItem>}
      {manages && !started && (
        <ActionMenuItem href={`/team/kalender/verschieben?id=${id}`}>Verschieben</ActionMenuItem>
      )}
      {data.review && (
        <form action={requestReviewAction}>
          <input type="hidden" name="id" value={id} />
          <ActionMenuItem type="submit">Um Bewertung bitten</ActionMenuItem>
        </form>
      )}
      {manages && (
        <CancelBookingButton
          bookingId={id}
          customerName={data.customerName}
          when={data.when}
          hasEmail={data.hasEmail}
          started={started}
        />
      )}
    </ActionMenu>
  );
}

export type CourseMenuData = {
  /** Irgendeine Anmeldung des Kurses; die Seiten finden darüber alle. */
  id: string;
  started: boolean;
  review: boolean;
  /** Seite zum Eintragen einer weiteren Person; null, wenn der Kurs voll ist. */
  addHref: string | null;
};

/** Was den ganzen Kurs betrifft. Nur für alle, die den Kalender verwalten. */
export function CourseMenu({ data, align }: { data: CourseMenuData; align?: "left" | "right" }) {
  if (data.started && !data.review) return null;
  return (
    <ActionMenu label="Ganzen Kurs verwalten" align={align}>
      {data.addHref && <ActionMenuItem href={data.addHref}>Person eintragen</ActionMenuItem>}
      {!data.started && (
        <ActionMenuItem href={`/team/kalender/kurs-verschieben?id=${data.id}`}>
          Ganzen Kurs verschieben
        </ActionMenuItem>
      )}
      {data.review && (
        <form action={requestReviewAction}>
          <input type="hidden" name="id" value={data.id} />
          <input type="hidden" name="umfang" value="kurs" />
          <ActionMenuItem type="submit">Ganzen Kurs um Bewertung bitten</ActionMenuItem>
        </form>
      )}
      {!data.started && (
        <ActionMenuItem href={`/team/kalender/kurs-absagen?id=${data.id}`} danger>
          Ganzen Kurs absagen
        </ActionMenuItem>
      )}
    </ActionMenu>
  );
}
