# shellcheck shell=bash
# Gemeinsames der Skripte in diesem Ordner. Wird eingebunden, nicht ausgeführt;
# das Arbeitsverzeichnis ist dabei schon der Projektordner.

STATE_DIR="${MONITOR_STATE_DIR:-/var/lib/driveonpoint-monitor}"

# Liest einen Wert aus .env, ohne die Datei als Umgebung zu laden.
envget() {
  # Bei doppelten Zeilen gilt die letzte — wie bei docker compose.
  grep -E "^$1=" .env 2>/dev/null | tail -n1 | cut -d= -f2- \
    | sed -E 's/\r$//; s/^["'\'']//; s/["'\'']$//'
}

# Geplante Wartung: solange diese Datei liegt, startet niemand die Anwendung
# neu und es kommen keine Mails, dass sie steht (siehe README). Gilt höchstens
# einen Tag — eine vergessene Datei schaltet die Überwachung nicht für immer ab.
WARTUNG_DATEI="$STATE_DIR/wartung"
wartung_aktiv() {
  [ -n "$(find "$WARTUNG_DATEI" -maxdepth 0 -mmin "-$(( ${WARTUNG_STUNDEN:-24} * 60 ))" 2>/dev/null)" ]
}

# Verzeichnis der Datenbank-Sicherungen, bewusst ausserhalb des Projekts: dort
# landeten Kundendaten im Git-Verlauf oder im Docker-Abbild.
sicherung_verzeichnis() {
  local dir
  dir="$(envget SICHERUNG_VERZEICHNIS)"
  printf '%s' "${dir:-/var/backups/driveonpoint}"
}

# melden "Kurztitel" "Text" — Mail an ALERT_EMAIL. Geht sie nicht raus, merkt
# sich ressourcen.sh die Meldung und versucht es beim nächsten Lauf wieder.
melden() {
  printf '%s\n' "$2" | deploy/ressourcen.sh melden "$1" || true
}
