-- Ab 1. Januar 2027 gibt es für Nothilfekurse keinen Ausweis auf Papier mehr.
-- Nur der unveränderte Vorgabetext wird ersetzt, eigene Texte bleiben stehen.
UPDATE "lesson_types"
SET "short_description" = '10 Stunden, ab 14 Jahren, inklusive digitaler Bestätigung'
WHERE "slug" = 'nothilfekurs' AND "short_description" = '10 Stunden, ab 14 Jahren, inklusive Ausweis';
