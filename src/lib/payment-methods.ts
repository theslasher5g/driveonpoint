import type { PaymentMethod } from "./db/schema";

/** Für Server und Browser. In der Reihenfolge, in der sie auf den Seiten stehen. */
export const PAYMENT_METHODS: readonly { value: PaymentMethod; label: string }[] = [
  { value: "twint", label: "TWINT" },
  { value: "bar", label: "Bar" },
  { value: "karte", label: "Karte" },
  { value: "rechnung", label: "Rechnung" },
  { value: "abo", label: "Abo" },
];

export const paymentLabel = (value: string | null): string | null =>
  PAYMENT_METHODS.find((method) => method.value === value)?.label ?? null;
