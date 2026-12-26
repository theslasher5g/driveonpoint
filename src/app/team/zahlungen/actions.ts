"use server";

import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { record } from "@/lib/audit";
import { assertPermission } from "@/lib/auth/guard";
import { can } from "@/lib/auth/permissions";
import type { SessionUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { bookings } from "@/lib/db/schema";
import { PAYMENT_METHODS } from "@/lib/payment-methods";
import { owedBefore } from "@/lib/payments";
import { formatPrice, isCalendarDay, todayInZurich, zurichToInstant } from "@/lib/time";

export type PaymentState = { error?: string; ok?: string };

const bookingId = (formData: FormData) => {
  const id = String(formData.get("id") ?? "");
  return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
};

const methodFrom = (formData: FormData) =>
  PAYMENT_METHODS.find((method) => method.value === formData.get("art"))?.value ?? null;

/** Fahrlehrpersonen kassieren selbst, aber nur bei ihren eigenen Terminen. */
const reachable = (user: SessionUser, id: string) =>
  and(
    eq(bookings.id, id),
    ne(bookings.status, "angefragt"),
    can(user.role, "kalender.verwalten") ? undefined : eq(bookings.staffId, user.id),
  );

function refresh() {
  revalidatePath("/team/zahlungen");
  revalidatePath("/team/kalender/zahlung");
  revalidatePath("/team/buchhaltung");
}

export async function markPaidAction(_previous: PaymentState, formData: FormData): Promise<PaymentState> {
  const user = await assertPermission("kalender.ansehen");
  const id = bookingId(formData);
  const method = methodFrom(formData);
  if (!id || !method) return { error: "Bitte wähle, wie bezahlt wurde." };

  const now = new Date();
  // Nur, was noch offen ist: zwei Personen, die denselben Termin abhaken,
  // sollen sich Datum und Zahlungsart nicht gegenseitig überschreiben.
  const [paid] = await db
    .update(bookings)
    .set({ paidAt: now, paymentMethod: method, updatedAt: now })
    .where(and(reachable(user, id), isNull(bookings.paidAt)))
    .returning({ reference: bookings.reference, priceRappen: bookings.priceRappen });
  if (!paid) {
    refresh();
    return { error: "Dieser Termin ist schon als bezahlt markiert oder nicht mehr da." };
  }

  await record("zahlung.erfasst", { id: user.id, label: user.name }, {
    referenz: paid.reference,
    preisRappen: paid.priceRappen,
    zahlungsart: method,
  });
  refresh();
  return { ok: "Als bezahlt markiert." };
}

/** Versehentlich abgehakt: zurück auf offen. */
export async function undoPaidAction(_previous: PaymentState, formData: FormData): Promise<PaymentState> {
  const user = await assertPermission("kalender.ansehen");
  const id = bookingId(formData);
  if (!id) return { error: "Diesen Termin gibt es nicht." };

  const [open] = await db
    .update(bookings)
    .set({ paidAt: null, paymentMethod: null, updatedAt: new Date() })
    .where(and(reachable(user, id), isNotNull(bookings.paidAt)))
    .returning({ reference: bookings.reference, priceRappen: bookings.priceRappen });
  if (open) {
    await record("zahlung.zurueckgenommen", { id: user.id, label: user.name }, {
      referenz: open.reference,
      preisRappen: open.priceRappen,
    });
  }
  refresh();
  return { ok: "Wieder auf offen gesetzt." };
}

/**
 * Einen verrechenbaren Ausfall erlassen (oder doch wieder verlangen). Ein
 * erbrachter Termin lässt sich nicht erlassen, dafür gibt es den Preis: er
 * zählt sonst weiter mit vollem Betrag zum Umsatz.
 */
export async function toggleWaivedAction(_previous: PaymentState, formData: FormData): Promise<PaymentState> {
  const user = await assertPermission("kalender.verwalten");
  const id = bookingId(formData);
  if (!id) return { error: "Diesen Termin gibt es nicht." };
  const waive = formData.get("erlassen") === "ja";

  const now = new Date();
  const [changed] = await db
    .update(bookings)
    .set({ chargeWaivedAt: waive ? now : null, updatedAt: now })
    .where(
      and(
        eq(bookings.id, id),
        isNull(bookings.paidAt),
        waive ? isNull(bookings.chargeWaivedAt) : isNotNull(bookings.chargeWaivedAt),
        or(eq(bookings.status, "abgesagt"), isNotNull(bookings.noShowAt)),
      ),
    )
    .returning({ reference: bookings.reference, priceRappen: bookings.priceRappen });
  if (changed) {
    await record(waive ? "zahlung.erlassen" : "zahlung.doch-verlangt", { id: user.id, label: user.name }, {
      referenz: changed.reference,
      preisRappen: changed.priceRappen,
    });
  }
  refresh();
  if (!changed) return { error: "Das liess sich nicht ändern. Die Seite zeigt jetzt den aktuellen Stand." };
  return { ok: waive ? "Betrag erlassen." : "Der Betrag ist wieder offen." };
}

export async function changePriceAction(_previous: PaymentState, formData: FormData): Promise<PaymentState> {
  const user = await assertPermission("kalender.verwalten");
  const id = bookingId(formData);
  // "95", "95.50", "95,50" und "1'200" sind alle üblich.
  const raw = String(formData.get("preis") ?? "").trim().replace(/['’\s]/g, "").replace(",", ".");
  if (!id) return { error: "Diesen Termin gibt es nicht." };
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(raw) || Number(raw) > 10_000) {
    return { error: "Bitte gib einen Betrag in Franken ein, zum Beispiel 95 oder 95.50." };
  }
  const priceRappen = Math.round(Number(raw) * 100);

  const [before] = await db
    .select({ reference: bookings.reference, priceRappen: bookings.priceRappen, paidAt: bookings.paidAt })
    .from(bookings)
    .where(reachable(user, id))
    .limit(1);
  if (!before) return { error: "Diesen Termin gibt es nicht." };
  if (before.paidAt) return { error: "Schon bezahlt. Setze den Termin zuerst wieder auf offen." };
  if (before.priceRappen === priceRappen) return { ok: "Der Preis bleibt gleich." };

  const changed = await db
    .update(bookings)
    // Der Name der Aktion gehört zum alten Preis und würde den neuen falsch erklären.
    .set({ priceRappen, appliedPromotionLabel: null, updatedAt: new Date() })
    .where(and(reachable(user, id), isNull(bookings.paidAt), eq(bookings.priceRappen, before.priceRappen)))
    .returning({ id: bookings.id });
  refresh();
  if (changed.length === 0) return { error: "Der Termin wurde eben geändert. Bitte prüfe ihn nochmals." };

  await record("buchung.preis-geaendert", { id: user.id, label: user.name }, {
    referenz: before.reference,
    preis: `CHF ${formatPrice(before.priceRappen)} → CHF ${formatPrice(priceRappen)}`,
  });
  return { ok: `Neuer Preis: CHF ${formatPrice(priceRappen)}.` };
}

/**
 * Alles vor einem Tag auf einmal abhaken. Beim Einführen dieser Liste gelten
 * sonst sämtliche früheren Termine als unbezahlt, weil es vorher keinen Ort
 * gab, das festzuhalten.
 */
export async function settleOldAction(_previous: PaymentState, formData: FormData): Promise<PaymentState> {
  const user = await assertPermission("buchhaltung.ansehen");
  const day = String(formData.get("vor") ?? "");
  if (!isCalendarDay(day)) return { error: "Bitte wähle ein Datum." };
  if (day > todayInZurich()) return { error: "Das Datum darf nicht in der Zukunft liegen." };

  const now = new Date();
  const settled = await db
    .update(bookings)
    .set({ paidAt: now, paymentMethod: null, updatedAt: now })
    .where(owedBefore(zurichToInstant(day, "00:00")))
    .returning({ id: bookings.id });
  if (settled.length > 0) {
    await record("zahlung.alte-abgehakt", { id: user.id, label: user.name }, { bis: day, anzahl: settled.length });
  }
  refresh();
  return {
    ok:
      settled.length === 0
        ? "Vor diesem Datum ist nichts offen."
        : settled.length === 1
          ? "Ein Termin ist als bezahlt markiert."
          : `${settled.length} Termine sind als bezahlt markiert.`,
  };
}
