/**
 * So lange nach dem Termin bleiben die Angaben der Kundschaft gespeichert:
 * zwei Jahre, wie die Ausbildungskarte (Art. 16 Fahrlehrerverordnung).
 * 731 statt 730 Tage, damit es auch über ein Schaltjahr nie weniger sind.
 *
 * Bewusst fest und keine Einstellung in der .env: dieselbe Frist steht in
 * Datenschutzerklärung, Bedingungen und Buchungsformular. Wer sie ändert,
 * muss auch dort nachziehen.
 */
export const CUSTOMER_RETENTION_DAYS = 731;

/**
 * Früher versprach das Buchungsformular die Löschung nach 30 Tagen.
 * Für Buchungen von damals (bis Ende 2026) gilt das weiter, auch wenn sie verschoben werden.
 */
export const FORMER_RETENTION_DAYS = 30;

/** Bemerkungen zu Abwesenheiten im Team können die Gesundheit betreffen und verschwinden früher. */
export const ABSENCE_NOTE_DAYS = 30;
