#!/usr/bin/env bash
set -uo pipefail

# Holt Sicherheitskorrekturen der Docker-Abbilder — dieselben Versionen,
# aber mit dem, was seit dem letzten Pull an Patches erschienen ist.
#
# - db (postgres:17-alpine), proxy (caddy:2-alpine): erneut gezogen, keine
#   neue Version im Sinn der Anwendung, nur ein aktuelleres Alpine darunter.
# - app: neu gebaut mit --pull, holt damit die aktuelle
#   node:22-bookworm-slim-Basis. npm ci hält sich an package-lock.json,
#   es ändert sich also nur die Betriebssystemschicht der Basis, kein
#   Anwendungscode und keine Abhängigkeitsversion.
#
# Zieht absichtlich NICHT neuen Programmcode (kein git pull) — ein Deploy
# neuer Funktionen bleibt eine bewusste, manuelle Entscheidung, siehe README.
#
# Damit das stimmt, baut es nur, wenn der Quelltext auf dem Server genau der
# ist, aus dem die laufende Anwendung gebaut wurde (Prüfsumme, siehe Stufe
# "stand" im Dockerfile). Nach einem "git pull" ohne anschliessendes
# "docker compose up -d --build" oder mit halbfertigen Änderungen im Ordner
# wird der Lauf übersprungen und per Mail gemeldet.
#
# Vorher wird die Datenbank gesichert. Antwortet die Anwendung nach dem Update
# nicht, kommen die bisherigen Abbilder zurück; sie bleiben bis zum nächsten
# Update als "<Projekt>-vorher:<Dienst>" liegen.
#
# Für den mail-Dienst gilt "--profile mail" nur, wenn er bereits Teil dieser
# Installation ist (siehe "docker compose --profile mail up -d --build" in
# der README) — sonst würde dieses Skript ihn ungefragt mit starten.

cd "$(dirname "$0")/.." || exit 1
# shellcheck source=deploy/gemeinsam.sh
. deploy/gemeinsam.sh
LOG="${UPDATES_LOG:-/var/log/driveonpoint-docker-updates.log}"
LOCK="${UPDATES_LOCK:-/var/lock/driveonpoint-docker-updates.lock}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health}"
HEALTH_WAIT="${HEALTH_WAIT:-180}"    # Sekunden, bis die neue Version antworten muss

# Der Build der App braucht in der Spitze rund 1,4 GB Arbeitsspeicher. Auf
# einem Server mit 2 GB und ohne Swap legt das alles lahm (Website nicht
# erreichbar, Last >100), bis der Build durch ist oder das System Prozesse
# beendet. Darum: nur bauen, wenn genug frei ist, mit niedrigster Priorität
# und mit Zeitlimit. Sonst wird der Lauf übersprungen — die Basisabbilder
# sind dann eben erst nächste Woche dran, die laufende Seite bleibt heil.
MIN_FREE_MB="${MIN_FREE_MB:-1600}"   # frei = verfügbarer RAM + freier Swap
BUILD_TIMEOUT="${BUILD_TIMEOUT:-40m}"

exec 8>"$LOCK"
flock -n 8 || exit 0
exec >> "$LOG" 2>&1

# Wird der Lauf von aussen beendet (die Serverüberwachung bricht ihn bei
# Überlastung ab, siehe deploy/ressourcen.sh), im Protokoll festhalten. Der
# Abbruch hindert das Skript auch daran, mit "up -d" weiterzumachen. Sind die
# Container schon ersetzt, läuft es dagegen zu Ende: sonst bliebe eine kaputte
# neue Version stehen, statt dass die alte zurückkommt.
REPLACING=0
TMP="$(mktemp -d)" || exit 1
trap 'rm -rf "$TMP"' EXIT
trap '[ "$REPLACING" -eq 1 ] || { echo "ABGEBROCHEN (Signal) um $(date -Is) — keine Container ersetzt."; exit 143; }' TERM INT

skip() {
  echo "ÜBERSPRUNGEN: $1"
  melden "Wöchentliches Update übersprungen" "Das wöchentliche Update der Docker-Abbilder wurde übersprungen: $1

Die Website läuft unverändert weiter, bekommt aber bis zum nächsten Lauf (Sonntag) keine Sicherheitskorrekturen."
  exit 0
}

fail() {
  echo "FEHLGESCHLAGEN: $1"
  melden "Wöchentliches Update fehlgeschlagen" "$1

Protokoll: $LOG"
  exit 1
}

container() { docker compose "${mail_profile[@]}" ps -aq "$1" 2>/dev/null | head -n1; }

# Läuft jeder Dienst, und antwortet die Anwendung? Dreimal hintereinander, damit
# ein Container in der Neustartschleife nicht zufällig als gesund durchgeht.
healthy() {
  local wait="$1" good=0 svc start
  start="$(date +%s)"
  while :; do
    good=$(( good + 1 ))
    for svc in "${services[@]}" app; do
      [ "$(docker inspect -f '{{.State.Status}}' "$(container "$svc")" 2>/dev/null)" = "running" ] || good=0
    done
    curl -fsS --max-time 10 -o /dev/null "$HEALTH_URL" 2>/dev/null || good=0
    [ "$good" -ge 3 ] && return 0
    [ "$good" -eq 0 ] && [ $(( $(date +%s) - start )) -ge "$wait" ] && return 1
    sleep 5
  done
}

echo "=== $(date -Is) ==="

if wartung_aktiv; then
  echo "Wartung angekündigt ($WARTUNG_DATEI) — übersprungen."
  exit 0
fi

mail_profile=()
services=(db proxy)
if [ -n "$(docker compose --profile mail ps -aq mail 2>/dev/null)" ]; then
  mail_profile=(--profile mail)
  services+=(mail)
  echo "Mail-Container ist Teil dieser Installation, wird mit aktualisiert."
fi

avail_mb="$(awk '$1=="MemAvailable:" {a=$2} $1=="SwapFree:" {s=$2} END {print int((a+s)/1024)}' /proc/meminfo)"
if [ "$avail_mb" -lt "$MIN_FREE_MB" ]; then
  skip "Nur $avail_mb MB Arbeits- und Auslagerungsspeicher frei, der Build braucht $MIN_FREE_MB MB. Tipp: Swap einrichten mit sudo deploy/swap-einrichten.sh"
fi

# Ohne gesunden Ausgangszustand liesse sich danach nicht beurteilen, ob das
# Update etwas kaputt gemacht hat — und "up -d" startete einen Dienst, den
# jemand absichtlich angehalten hat.
healthy 30 || skip "Die Anwendung ist schon vor dem Update nicht in Ordnung oder ein Container wurde angehalten. Nachsehen mit: docker compose ps -a"

running="$(docker compose exec -T app cat /app/quellstand 2>/dev/null)"
docker build -q --target quellstand -o "type=local,dest=$TMP" . >/dev/null \
  || fail "Die Prüfsumme des Quelltexts liess sich nicht berechnen (docker build). Fehlt das Paket docker-buildx-plugin? Es wurde nichts verändert."
if [ "$running" != "$(cat "$TMP/quellstand")" ]; then
  skip "Der Quelltext in $(pwd) ist nicht der, aus dem die laufende Website gebaut wurde. Entweder wurde nach einem \"git pull\" nicht neu gebaut, oder im Ordner liegen geänderte oder zusätzliche Dateien (anzeigen mit: git status). Ist der Stand so gewollt, einmal aufschalten: docker compose${mail_profile[*]:+ --profile mail} up -d --build — danach laufen die Updates wieder von selbst."
fi

deploy/backup.sh || skip "Die Sicherung der Datenbank vor dem Update ist fehlgeschlagen (eigene Mail dazu)."

# Bisherige Abbilder unter eigenem Namen festhalten: der Name in der
# docker-compose.yml zeigt gleich auf das neue, und namenlose räumt "prune" weg.
keep="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$(container app)")-vorher"
declare -A ref=()
for svc in "${services[@]}" app; do
  ref[$svc]="$(docker inspect -f '{{.Config.Image}}' "$(container "$svc")")"
  docker tag "$(docker inspect -f '{{.Image}}' "$(container "$svc")")" "$keep:$svc" \
    || fail "Das bisherige Abbild von $svc liess sich nicht festhalten. Es wurde nichts verändert."
done

docker compose "${mail_profile[@]}" pull -q "${services[@]}" \
  || fail "Die Abbilder liessen sich nicht herunterladen. Die Website läuft unverändert weiter; nächster Versuch am Sonntag."
nice -n 19 ionice -c 3 timeout "$BUILD_TIMEOUT" \
  docker compose "${mail_profile[@]}" build -q --pull app \
  || fail "Der Build der Anwendung ist fehlgeschlagen oder hat länger als $BUILD_TIMEOUT gedauert. Die Website läuft unverändert weiter; nächster Versuch am Sonntag."

REPLACING=1
if ! { docker compose "${mail_profile[@]}" up -d && healthy "$HEALTH_WAIT"; }; then
  echo "Nach dem Update nicht gesund — zurück auf die bisherigen Abbilder."
  docker compose logs --tail 50 app
  for svc in "${services[@]}" app; do docker tag "$keep:$svc" "${ref[$svc]}"; done
  if docker compose "${mail_profile[@]}" up -d --no-build --pull never && healthy "$HEALTH_WAIT"; then
    fail "Nach dem Update der Docker-Abbilder lief die Anwendung nicht mehr richtig. Die bisherigen Abbilder wurden wieder eingesetzt, die Website läuft damit. Am Sonntag folgt der nächste Versuch; kommt diese Mail wieder, bitte nachsehen."
  fi
  fail "Nach dem Update der Docker-Abbilder läuft die Anwendung nicht, und auch die bisherigen Abbilder bringen sie nicht zurück. BITTE SOFORT NACHSEHEN: docker compose ps -a / docker compose logs --tail 100 app"
fi

# Räumt nur namenlose Abbilder weg, also überholte Zwischenstände — keine
# laufenden und nicht die eben festgehaltenen.
docker image prune -f --filter "until=72h" >/dev/null

echo "Fertig."
