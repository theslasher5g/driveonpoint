#!/usr/bin/env bash
set -uo pipefail

# Sichert die Datenbank in eine Datei ausserhalb des Projekts und prüft sie.
# Läuft täglich per Cron (deploy/install-cron.sh) und vor jedem wöchentlichen
# Update (deploy/docker-updates.sh). Von Hand:
#
#   sudo deploy/backup.sh
#
# Einstellungen in .env (alle freiwillig):
#   SICHERUNG_VERZEICHNIS   Vorgabe /var/backups/driveonpoint
#   SICHERUNG_TAGE          Vorgabe 30 — so lange bleiben Sicherungen liegen.
#                           Sie enthalten auch schon gelöschte Kundendaten,
#                           darum nicht länger als die Löschfrist.
#   SICHERUNG_RCLONE_ZIEL   Kopie ausser Haus, z. B. "ablage:driveonpoint";
#                           leer = keine
#   SICHERUNG_PASSWORTDATEI Pflicht für die Kopie ausser Haus: sie wird damit
#                           verschlüsselt (gpg, AES-256)
#
# Zurückspielen: siehe README, Abschnitt "Sicherung". Exitcode 0, sobald die
# Sicherung auf diesem Server liegt und geprüft ist.

cd "$(dirname "$0")/.." || exit 1
# shellcheck source=deploy/gemeinsam.sh
. deploy/gemeinsam.sh

# Die Dateien enthalten alle Kundendaten: nur für root lesbar.
umask 077

LOG="${BACKUP_LOG:-/var/log/driveonpoint-backup.log}"
MIN_BYTES="${BACKUP_MIN_BYTES:-10000}"   # schon eine leere Datenbank ergibt mehr
DIR="$(sicherung_verzeichnis)"
DAYS="$(envget SICHERUNG_TAGE)"; DAYS="${DAYS:-30}"
REMOTE="$(envget SICHERUNG_RCLONE_ZIEL)"
PASSFILE="$(envget SICHERUNG_PASSWORTDATEI)"
TMP=""

log() { echo "$(date -Is) $*" | tee -a "$LOG"; }
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP"; }
trap cleanup EXIT
trap 'exit 143' TERM INT

fail() {
  log "FEHLGESCHLAGEN: $1"
  melden "Datenbank-Sicherung fehlgeschlagen" "Die Sicherung der Datenbank ist fehlgeschlagen: $1

Bestehende Sicherungen in $DIR bleiben unverändert. Einzelheiten: $LOG
Nach dem Beheben von Hand auslösen: sudo deploy/backup.sh"
  exit 1
}

case "$DAYS" in ''|*[!0-9]*|0) fail "SICHERUNG_TAGE muss eine ganze Zahl ab 1 sein (ist: $DAYS)." ;; esac
case "$(realpath -m "$DIR")/" in
  "$(pwd -P)"/*) fail "SICHERUNG_VERZEICHNIS liegt im Projektordner ($DIR). Dort gerieten Kundendaten in Git oder ins Docker-Abbild." ;;
esac
mkdir -p "$DIR" && chmod 700 "$DIR" || fail "Kann $DIR nicht anlegen."

exec 9>"$DIR/.lock"
flock -n 9 || { log "Es läuft schon eine Sicherung — übersprungen."; exit 0; }

# Reste eines abgeschossenen Laufs.
find "$DIR" -maxdepth 1 -name '.unfertig.*' -exec rm -rf {} +
TMP="$(mktemp -d "$DIR/.unfertig.XXXXXX")" || fail "Kann in $DIR nicht schreiben."
DUMP="$TMP/dump"
NAME="driveonpoint-$(date +%Y-%m-%d_%H%M%S).dump"

# Die Variablen setzt der Container selbst — so stimmen Name und Benutzer auch
# dann, wenn sie in .env anders heissen.
# shellcheck disable=SC2016
timeout 30m docker compose exec -T db \
  sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < /dev/null > "$DUMP" 2>>"$LOG" \
  || fail "pg_dump meldet einen Fehler (läuft der Container db?)."

SIZE="$(stat -c %s "$DUMP")"
[ "$SIZE" -ge "$MIN_BYTES" ] || fail "Die Datei ist mit $SIZE Bytes verdächtig klein."

# Inhaltsverzeichnis: sind die wichtigen Tabellen drin?
timeout 5m docker compose exec -T db pg_restore -l < "$DUMP" > "$TMP/inhalt" 2>>"$LOG" \
  || fail "pg_restore kann die Datei nicht lesen."
for table in bookings staff lesson_types; do
  grep -E "TABLE DATA public $table " "$TMP/inhalt" >/dev/null || fail "In der Sicherung fehlt die Tabelle $table."
done
# Das Inhaltsverzeichnis steht am Anfang; eine abgeschnittene Datei fällt erst
# auf, wenn sie einmal ganz gelesen und entpackt wird.
timeout 30m docker compose exec -T db pg_restore -f /dev/null < "$DUMP" 2>>"$LOG" \
  || fail "Die Datei ist unvollständig oder beschädigt."

# Erst jetzt unter dem richtigen Namen — was so heisst, ist geprüft.
sync "$DUMP"
mv "$DUMP" "$DIR/$NAME" || fail "Umbenennen nach $DIR/$NAME ging nicht."
log "Gesichert: $DIR/$NAME ($(( SIZE / 1024 )) KB)"

# Nur nach einer gelungenen Sicherung aufräumen: scheitern sie wochenlang,
# soll nicht auch noch die letzte brauchbare verschwinden.
find "$DIR" -maxdepth 1 -name 'driveonpoint-*.dump' -mmin "+$(( DAYS * 1440 ))" -print -delete \
  | while read -r old; do log "Abgelaufen, gelöscht: $old"; done

# --- Kopie ausser Haus (freiwillig) -----------------------------------------
offsite() {
  command -v rclone >/dev/null || { log "rclone ist nicht installiert."; return 1; }
  command -v gpg >/dev/null || { log "gpg ist nicht installiert."; return 1; }
  [ -s "$PASSFILE" ] || { log "SICHERUNG_PASSWORTDATEI fehlt oder ist leer — unverschlüsselt wird nichts hochgeladen."; return 1; }
  mkdir "$TMP/gnupg"
  GNUPGHOME="$TMP/gnupg" gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" \
    --symmetric --cipher-algo AES256 -o "$TMP/$NAME.gpg" "$DIR/$NAME" 2>>"$LOG" || return 1
  timeout 60m rclone copyto "$TMP/$NAME.gpg" "$REMOTE/$NAME.gpg" 2>>"$LOG" || return 1
  # Dieselbe Frist auch dort, sonst überlebten gelöschte Kundendaten in der Ablage.
  timeout 10m rclone delete --min-age "${DAYS}d" --include 'driveonpoint-*.dump.gpg' "$REMOTE" 2>>"$LOG"
}
if [ -n "$REMOTE" ]; then
  if offsite; then
    log "Verschlüsselte Kopie: $REMOTE/$NAME.gpg"
  else
    log "Kopie ausser Haus FEHLGESCHLAGEN"
    melden "Kopie der Sicherung ausser Haus fehlgeschlagen" "Die Datenbank ist gesichert ($DIR/$NAME), aber die Kopie nach $REMOTE oder das Löschen alter Kopien dort ist fehlgeschlagen. Einzelheiten: $LOG"
  fi
fi
exit 0
