/** Ohne "server-only": die Hinweise stehen auch in Formularen. */
export const NOTHILFE_SLUG = "nothilfekurs";

/**
 * Seit 1. Januar 2027 zählt nur noch die digital erfasste Bestätigung, und
 * das Strassenverkehrsamt findet sie über die FABER-PIN der Person
 * (nothilfekurs-sehtest.fuehrerausweise.ch). Wir fragen die Nummer nicht beim
 * Buchen ab und speichern sie nirgends: gebraucht wird sie nur im Kurs.
 */
export const FABER_PIN_HINT =
  "Bring deine FABER-PIN mit. Du bekommst sie schriftlich vom Strassenverkehrsamt, wenn du das Gesuch für den Lernfahrausweis stellst. Damit bestätigen wir deinen Kurs digital. Hast du noch keine, melde dich bitte vor dem Kurs bei uns.";
