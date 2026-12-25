#!/usr/bin/env bash
set -uo pipefail

# Überwacht den Server (Arbeitsspeicher, Prozessor, Festplatte, Docker-
# Container, Erreichbarkeit der Anwendung) und schickt bei Problemen eine Mail
# von inbox@driveonpoint.ch an ALERT_EMAIL (aus .env).
#
#   deploy/ressourcen.sh            — Prüflauf (vom Cron alle 3 Minuten)
#   deploy/ressourcen.sh status     — Werte anzeigen, nichts senden, nichts speichern
#   deploy/ressourcen.sh test       — Testmail mit den aktuellen Werten senden
#   deploy/ressourcen.sh melden "Titel" < Text
#                                   — Meldung eines anderen Skripts verschicken
#
# Läuft bewusst ausserhalb der Anwendung, direkt auf dem Server: Eine
# abgestürzte oder festgefahrene Anwendung kann sich nicht selbst melden.
#
# Mails gehen dieselbe Strecke wie die der Anwendung (SMTP_* aus .env): über
# den mitgelieferten mail-Container oder einen externen Anbieter. Läuft der
# Mailserver auf demselben Server und fällt mit aus, kommt keine Warnung an —
# dafür ALERT_EMAIL auf eine Adresse bei einem anderen Anbieter legen.
#
# Selbstheilung (abschaltbar mit SELBSTHEILUNG=aus in .env), jede Aktion mit Mail:
#  1. Antwortet die Anwendung 3 Läufe in Folge nicht (~9 Min), startet das Skript
#     den Container "app" neu — höchstens einmal pro Stunde und 3-mal pro Tag.
#     Meldet die App ein Problem mit der Datenbank (503), wird nichts neu
#     gestartet: ein Neustart der App hilft dann nicht. Ebenso wenig, wenn der
#     Container angehalten wurde (docker compose stop) — das war Absicht, denn
#     nach einem Absturz startet Docker ihn von selbst.
#  2. Läuft das wöchentliche Update (docker-updates.sh), während der Server fast
#     keinen Speicher mehr frei hat und überlastet ist (2 Läufe in Folge), wird
#     der Build abgebrochen. Die Website bleibt auf der bisherigen Version.
# Ganze Server werden nie neu gestartet und keine anderen Prozesse beendet.
#
# Vor geplanten Arbeiten: sudo touch /var/lib/driveonpoint-monitor/wartung
# Solange die Datei liegt (höchstens 24 Stunden), gibt es weder Neustarts noch
# Meldungen zu Containern und Erreichbarkeit. Danach die Datei wieder löschen.
#
# Pro Problem gibt es eine Mail beim Auftreten, eine Erinnerung alle
# REPEAT_HOURS Stunden, solange es besteht, und eine Entwarnung am Ende.

cd "$(dirname "$0")/.." || exit 1
# shellcheck source=deploy/gemeinsam.sh
. deploy/gemeinsam.sh

# Zustandsdateien, Protokoll und die Mail-Zwischendatei nur für root lesbar.
umask 077

# Docker-Befehle können hängen, gerade wenn der Server unter Druck steht. Ohne
# Zeitlimit würde sich alle 3 Minuten ein weiterer Lauf dahinter aufstauen.
dk() { timeout 20 docker "$@"; }

# --- Schwellen (per Umgebungsvariable überschreibbar) ----------------------
RAM_MIN_AVAILABLE_PCT="${RAM_MIN_AVAILABLE_PCT:-12}"   # Warnung, wenn weniger frei
SWAP_MAX_USED_PCT="${SWAP_MAX_USED_PCT:-50}"           # Warnung, wenn mehr belegt
CPU_MAX_PCT="${CPU_MAX_PCT:-90}"                       # Auslastung, die als hoch gilt …
CPU_RUNS="${CPU_RUNS:-3}"                              # … wenn sie so viele Läufe in Folge anhält
DISK_MAX_PCT="${DISK_MAX_PCT:-85}"                     # Warnung, wenn Dateisystem voller
INODE_MAX_PCT="${INODE_MAX_PCT:-90}"
HEALTH_RUNS="${HEALTH_RUNS:-2}"                        # Fehlversuche in Folge bis zur Warnung
HEALTH_MAX_SECONDS="${HEALTH_MAX_SECONDS:-5}"          # langsamer als das gilt als Problem
LOAD_PER_CORE_MAX="${LOAD_PER_CORE_MAX:-4}"            # Systemlast pro Kern, ab der gewarnt wird
REPEAT_HOURS="${REPEAT_HOURS:-6}"
HEAL_APP_RUNS="${HEAL_APP_RUNS:-3}"                    # Läufe ohne Antwort bis zum Neustart der App
HEAL_APP_PER_DAY="${HEAL_APP_PER_DAY:-3}"              # höchstens so viele Neustarts pro 24 h
HEAL_COOLDOWN_MIN="${HEAL_COOLDOWN_MIN:-60}"           # Mindestabstand zwischen zwei Neustarts
HEAL_BUILD_RAM_PCT="${HEAL_BUILD_RAM_PCT:-5}"          # Build abbrechen, wenn weniger RAM frei …
BACKUP_MAX_HOURS="${BACKUP_MAX_HOURS:-26}"             # so alt darf die jüngste Sicherung sein
LOG="${MONITOR_LOG:-/var/log/driveonpoint-ressourcen.log}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health}"

MODE="${1:-pruefen}"
case "$MODE" in
  pruefen|status|test|melden) ;;
  *) echo "Aufruf: $0 [status|test|melden \"Titel\"]" >&2; exit 2 ;;
esac

# --- .env lesen (nur die nötigen Schlüssel, ohne die Datei zu laden) --------
ALERT_EMAIL="$(envget ALERT_EMAIL)"
MAIL_FROM="$(envget MAIL_FROM)"; MAIL_FROM="${MAIL_FROM:-DriveOnPoint <inbox@driveonpoint.ch>}"
SMTP_HOST="$(envget SMTP_HOST)"; SMTP_HOST="${SMTP_HOST:-mail}"
SMTP_PORT="$(envget SMTP_PORT)"; SMTP_PORT="${SMTP_PORT:-587}"
SMTP_SECURE="$(envget SMTP_SECURE)"
SMTP_USER="$(envget SMTP_USER)"
SMTP_PASS="$(envget SMTP_PASS)"
HEAL="$(envget SELBSTHEILUNG)"; HEAL="${HEAL:-an}"
FROM_ADDR="$(printf '%s' "$MAIL_FROM" | sed -E 's/^.*<([^>]+)>.*$/\1/')"
HOST="$(hostname)"

log() { [ "$MODE" = "status" ] && echo "$*" || echo "$(date -Is) $*" >> "$LOG" 2>/dev/null || true; }

# --- Mailversand ------------------------------------------------------------
mime_subject() { printf '=?UTF-8?B?%s?=' "$(printf '%s' "$1" | base64 -w0)"; }

send_mail() {
  local subject="$1" body="$2" msg
  msg="$(mktemp)"
  {
    printf 'From: %s\n' "$MAIL_FROM"
    printf 'To: %s\n' "$ALERT_EMAIL"
    printf 'Subject: %s\n' "$(mime_subject "$subject")"
    printf 'Date: %s\n' "$(date -R)"
    printf 'Message-ID: <%s.%s@%s>\n' "$(date +%s)" "$RANDOM" "${HOST}"
    printf 'MIME-Version: 1.0\nContent-Type: text/plain; charset=UTF-8\nContent-Transfer-Encoding: 8bit\n'
    printf 'Auto-Submitted: auto-generated\n\n'
    printf '%s\n' "$body"
  } > "$msg"

  local ok=1 target scheme="smtp" opts=()
  target="$SMTP_HOST"
  if [ "$SMTP_HOST" = "mail" ]; then
    # Der mitgelieferte mail-Container hat keinen Port auf dem Host; seine
    # Adresse im internen Docker-Netz ist von hier aus erreichbar.
    local cid
    cid="$(dk compose ps -q mail 2>/dev/null | head -n1)"
    [ -n "$cid" ] && target="$(dk inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$cid" 2>/dev/null | awk '{print $1}')"
    [ -z "${cid:-}" ] && target=""
  fi
  case "$SMTP_HOST" in
    127.*|localhost|mail) ;;                          # lokal bzw. internes Netz: ohne TLS
    *) if [ "$SMTP_SECURE" = "true" ]; then scheme="smtps"; else opts+=(--ssl-reqd); fi ;;
  esac

  # Zugangsdaten über stdin statt als Argument: Argumente stehen für jeden
  # Benutzer des Servers in der Prozessliste (ps), stdin nicht.
  local auth=""
  if [ -n "$SMTP_USER" ]; then
    auth="$(printf '%s:%s' "$SMTP_USER" "$SMTP_PASS" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
    auth="user = \"$auth\""
  fi

  if [ -n "$target" ] && printf '%s\n' "$auth" | curl -sS --max-time 30 --crlf -K - "${opts[@]}" \
      --url "${scheme}://${target}:${SMTP_PORT}" \
      --mail-from "$FROM_ADDR" --mail-rcpt "$ALERT_EMAIL" -T "$msg" >/dev/null 2>>"${LOG}"; then
    ok=0
  elif [ "$SMTP_HOST" = "mail" ] && command -v docker >/dev/null \
      && timeout 60 docker compose exec -T mail sendmail -i -f "$FROM_ADDR" "$ALERT_EMAIL" < "$msg" 2>>"${LOG}"; then
    ok=0
  fi
  rm -f "$msg"
  return $ok
}

# --- Einmalige Meldungen, die noch nicht verschickt werden konnten ----------
# Ein laufendes Problem wird beim nächsten Lauf wieder erkannt, ein Ereignis
# (Neustart, gescheiterte Sicherung) nicht: ging seine Mail nicht raus, wäre es
# verloren. Je Zeile Titel und Text, beide base64.
QUEUE="$STATE_DIR/ereignisse-offen"
MAX_QUEUED=50

b64() { printf '%s' "$1" | base64 -w0; }

queue_event() { printf '%s %s\n' "$(b64 "$1")" "$(b64 "$2")" >> "$3"; }

# Übernimmt die offenen Meldungen in EVENTS. Erst umbenennen, dann lesen: ein
# anderes Skript darf währenddessen neue anhängen.
load_events() {
  local t e
  [ -s "$QUEUE" ] && mv "$QUEUE" "$QUEUE.neu" && cat "$QUEUE.neu" >> "$QUEUE.aktiv" && rm -f "$QUEUE.neu"
  [ -s "$QUEUE.aktiv" ] || return 0
  while read -r t e; do
    EVTITLE+=("$(printf '%s' "$t" | base64 -d)"); EVENTS+=("$(printf '%s' "$e" | base64 -d)")
  done < <(tail -n "$MAX_QUEUED" "$QUEUE.aktiv")
}

save_events() {
  local i
  rm -f "$QUEUE.aktiv"
  for i in "${!EVENTS[@]}"; do queue_event "${EVTITLE[$i]}" "${EVENTS[$i]}" "$QUEUE.aktiv"; done
}

# --- Messwerte --------------------------------------------------------------
# Leer anlegen (=()): sonst wirft ${#PROBLEM[@]} unter "set -u" einen Fehler,
# solange kein Problem vorliegt — also im Normalfall.
declare -A PROBLEM=()    # Schlüssel -> Beschreibung (aktuell bestehende Probleme)
declare -A NEEDRUNS=()   # Schlüssel -> Läufe in Folge, bis gewarnt wird
declare -A TITLE=()      # Schlüssel -> Kurztitel für die Betreffzeile
declare -a EVTITLE=()
declare -a EVENTS=()        # einmalige Ereignisse (Neustart eines Containers)

meminfo() { awk -v k="$1:" '$1==k {print $2}' /proc/meminfo; }

check_ram() {
  local total avail stotal sfree pct spct
  total="$(meminfo MemTotal)"; avail="$(meminfo MemAvailable)"
  stotal="$(meminfo SwapTotal)"; sfree="$(meminfo SwapFree)"
  pct=$(( avail * 100 / total )); RAM_PCT="$pct"
  RAM_LINE="Arbeitsspeicher: $(( (total - avail) / 1024 )) von $(( total / 1024 )) MB belegt, ${pct} % frei"
  if [ "$pct" -lt "$RAM_MIN_AVAILABLE_PCT" ]; then
    TITLE[ram]="Arbeitsspeicher fast voll"; PROBLEM[ram]="Arbeitsspeicher fast voll: nur noch ${pct} % frei ($(( avail / 1024 )) von $(( total / 1024 )) MB). Wird er ganz voll, beendet das System Prozesse oder der Server steht still."
    NEEDRUNS[ram]=1
  fi
  if [ "${stotal:-0}" -gt 0 ]; then
    spct=$(( (stotal - sfree) * 100 / stotal ))
    SWAP_LINE="Auslagerungsspeicher (Swap): ${spct} % von $(( stotal / 1024 )) MB belegt"
    if [ "$spct" -gt "$SWAP_MAX_USED_PCT" ]; then
      TITLE[swap]="Swap stark belegt"; PROBLEM[swap]="Auslagerungsspeicher zu ${spct} % belegt. Das System weicht auf die Festplatte aus und wird dadurch sehr langsam."
      NEEDRUNS[swap]=1
    fi
  else
    SWAP_LINE="Auslagerungsspeicher (Swap): keiner eingerichtet"
  fi
}

cpu_sample() {   # Auslastung in Prozent über 5 Sekunden
  local -a c
  local idle1 total1 idle2 total2 dt
  read -r -a c < /proc/stat      # cpu user nice system idle iowait irq softirq steal
  idle1=$(( c[4] + c[5] )); total1=$(( c[1] + c[2] + c[3] + c[4] + c[5] + c[6] + c[7] + c[8] ))
  sleep 5
  read -r -a c < /proc/stat
  idle2=$(( c[4] + c[5] )); total2=$(( c[1] + c[2] + c[3] + c[4] + c[5] + c[6] + c[7] + c[8] ))
  dt=$(( total2 - total1 ))
  [ "$dt" -le 0 ] && { echo 0; return; }
  echo $(( 100 * (dt - (idle2 - idle1)) / dt ))
}

check_cpu() {
  local cpu cores load
  cpu="$(cpu_sample)"; cores="$(nproc)"; load="$(cut -d' ' -f1-3 /proc/loadavg)"; CPU_PCT="$cpu"
  CPU_LINE="Prozessor: ${cpu} % ausgelastet ($cores Kerne, Last 1/5/15 Min: $load)"
  if [ "$cpu" -ge "$CPU_MAX_PCT" ]; then
    TITLE[cpu]="Prozessor überlastet"; PROBLEM[cpu]="Prozessor dauerhaft hoch ausgelastet (jetzt ${cpu} %, Last $load bei $cores Kernen)."
    NEEDRUNS[cpu]="$CPU_RUNS"
  fi
  # Die Systemlast verrät mehr als die Auslastung: Ein Server, der wegen
  # Speichermangel ständig auslagert oder wartet, steht bei 60 % CPU und
  # Last 100 faktisch still.
  PER_CORE="$(awk -v l="${load%% *}" -v c="$cores" 'BEGIN {printf "%d", l / c}')"
  if [ "$PER_CORE" -ge "$LOAD_PER_CORE_MAX" ]; then
    TITLE[load]="Server überlastet"; PROBLEM[load]="Server überlastet: Systemlast ${load%% *} bei $cores Kern(en) (normal: unter $cores). Meist Speichermangel, ein laufender Build oder ein Dauerangriff — die Website ist dann sehr langsam oder nicht erreichbar."
    NEEDRUNS[load]=2
  fi
}

check_disk() {
  DISK_LINES=""
  local seen="" mount pct use ipct
  # Jedes echte Dateisystem einmal; Docker-Overlays und Pseudo-Dateisysteme überspringen.
  while read -r dev _ _ _ pct mount; do
    case "$dev" in /dev/loop*) continue ;; /dev/*) ;; *) continue ;; esac
    case " $seen " in *" $dev "*) continue ;; esac
    seen="$seen $dev"
    use="${pct%\%}"
    ipct="$(df -Pi "$mount" 2>/dev/null | awk 'NR==2 {gsub("%","",$5); print ($5=="-"?0:$5)}')"
    DISK_LINES+="Festplatte $mount: ${use} % belegt, $(df -Ph "$mount" | awk 'NR==2 {print $4}') frei (Inodes ${ipct:-0} %)"$'\n'
    if [ "$use" -ge "$DISK_MAX_PCT" ]; then
      TITLE[disk:$mount]="Festplatte $mount fast voll"; PROBLEM[disk:$mount]="Festplatte $mount ist zu ${use} % voll ($(df -Ph "$mount" | awk 'NR==2 {print $4}') frei). Ist sie voll, kann die Datenbank nicht mehr schreiben."
      NEEDRUNS[disk:$mount]=1
    fi
    if [ "${ipct:-0}" -ge "$INODE_MAX_PCT" ]; then
      TITLE[inode:$mount]="Inodes auf $mount knapp"; PROBLEM[inode:$mount]="Auf $mount sind ${ipct} % der Dateieinträge (Inodes) belegt."
      NEEDRUNS[inode:$mount]=1
    fi
  done < <(df -P 2>/dev/null | awk 'NR>1')
}

check_docker() {
  DOCKER_LINE=""
  command -v docker >/dev/null || return 0
  local svc cid info status restarts oom started key last
  for svc in app db proxy; do
    # Mit -a: angehaltene Container sollen als solche erkannt werden.
    cid="$(dk compose ps -aq "$svc" 2>/dev/null | head -n1)"
    if [ -z "$cid" ]; then
      TITLE[container:$svc]="Container $svc läuft nicht"; PROBLEM[container:$svc]="Der Container \"$svc\" existiert nicht (docker compose ps -a)."
      NEEDRUNS[container:$svc]=2
      continue
    fi
    info="$(dk inspect -f '{{.State.Status}} {{.RestartCount}} {{.State.OOMKilled}} {{.State.StartedAt}}' "$cid" 2>/dev/null)" || continue
    read -r status restarts oom started <<< "$info"
    [ "$svc" = "app" ] && APP_STATUS="$status"
    DOCKER_LINE+="Container $svc: $status, Neustarts $restarts"$'\n'
    if [ "$status" != "running" ]; then
      TITLE[container:$svc]="Container $svc läuft nicht"; PROBLEM[container:$svc]="Der Container \"$svc\" läuft nicht (Status: $status)."
      [ "$status" = "exited" ] && PROBLEM[container:$svc]="Der Container \"$svc\" wurde angehalten und startet nicht von selbst. Wieder starten: docker compose up -d"
      NEEDRUNS[container:$svc]=2
    fi
    # Neustart seit dem letzten Lauf? Dann einmalig melden, mit Hinweis auf Speichermangel.
    key="$restarts $started"
    last="$(cat "$STATE_DIR/start-$svc" 2>/dev/null || true)"
    if [ "$MODE" = "pruefen" ]; then
      if [ -n "$last" ] && [ "$last" != "$key" ] && ! wartung_aktiv; then
        EVTITLE+=("Container $svc neu gestartet"); EVENTS+=("Der Container \"$svc\" wurde neu gestartet ($(date -d "$started" '+%d.%m.%Y %H:%M' 2>/dev/null || echo "$started")).$([ "$oom" = "true" ] && echo " Der Docker-Daemon meldet: wegen Speichermangel beendet (OOM).")")
      fi
      printf '%s\n' "$key" > "$STATE_DIR/start-$svc"
    fi
  done
}

check_health() {
  local out body t detail
  # Die App antwortet auch bei hängender Datenbank nach 3 Sekunden (mit 503);
  # läuft das Zeitlimit hier ab, hängt wirklich sie selbst.
  out="$(curl -s --max-time 10 -w '\n%{time_total} %{http_code}' "$HEALTH_URL" 2>/dev/null)"
  body="$(printf '%s' "${out%$'\n'*}" | head -c 200)"; out="${out##*$'\n'}"
  t="${out%% *}"; HEALTH_CODE="${out##* }"; [ -n "$HEALTH_CODE" ] || HEALTH_CODE="000"
  case "$HEALTH_CODE" in
    2??|3??)
      HEALTH_LINE="Anwendung: antwortet (${t} s)"; HEALTH_T="${t}s"
      if awk -v t="$t" -v m="$HEALTH_MAX_SECONDS" 'BEGIN {exit !(t > m)}'; then
        TITLE[healthslow]="Anwendung antwortet langsam"; PROBLEM[healthslow]="Die Anwendung antwortet sehr langsam (${t} Sekunden statt unter einer)."
        NEEDRUNS[healthslow]=2
      fi
      return ;;
    503)
      if [[ "$body" == *"nicht bereit"* ]]; then
        HEALTH_503="Die Datenbank läuft, ist aber nicht auf dem Stand der Anwendung: eine Migration ist gescheitert. Seiten können Fehler zeigen. Grund nachlesen: docker compose logs app | grep -A20 'NICHT BEREIT'"
      else
        HEALTH_503="Sie erreicht die Datenbank nicht. Bitte prüfen: docker compose ps db / docker compose logs db"
      fi
      detail="Die Anwendung läuft, meldet aber ein Problem mit der Datenbank (Status 503). $HEALTH_503"
      TITLE[health]="Anwendung meldet Datenbankfehler" ;;
    *)
      detail="Die Anwendung antwortet nicht auf $HEALTH_URL (Status $HEALTH_CODE) — die Website ist vermutlich nicht erreichbar."
      TITLE[health]="Anwendung antwortet nicht" ;;
  esac
  HEALTH_LINE="Anwendung: gestört ($HEALTH_URL, Status $HEALTH_CODE)"; HEALTH_T="keine"
  PROBLEM[health]="$detail"
  NEEDRUNS[health]="$HEALTH_RUNS"
}

# Läuft die nächtliche Sicherung überhaupt? Scheitert sie, meldet sich
# backup.sh selbst; hier fällt auf, wenn sie gar nicht erst startet.
check_backup() {
  if ! crontab -l 2>/dev/null | grep 'deploy/backup\.sh' >/dev/null; then
    if [ "$MODE" = "pruefen" ] && [ ! -f "$STATE_DIR/hinweis-sicherung" ]; then
      touch "$STATE_DIR/hinweis-sicherung"
      EVTITLE+=("Keine Sicherung eingerichtet")
      EVENTS+=("Die Datenbank wird nicht automatisch gesichert. Einmalig einrichten: sudo deploy/install-cron.sh (siehe README, Abschnitt Sicherung). Dieser Hinweis kommt nur einmal.")
    fi
    return 0
  fi
  local dir; dir="$(sicherung_verzeichnis)"
  if [ -z "$(find "$dir" -maxdepth 1 -name 'driveonpoint-*.dump' -mmin "-$(( BACKUP_MAX_HOURS * 60 ))" 2>/dev/null | head -n1)" ]; then
    TITLE[sicherung]="Keine aktuelle Sicherung"
    PROBLEM[sicherung]="In $dir liegt keine Datenbank-Sicherung aus den letzten $BACKUP_MAX_HOURS Stunden. Von Hand auslösen: sudo deploy/backup.sh (Protokoll: /var/log/driveonpoint-backup.log)"
    # Gut ein Tag Geduld: direkt nach dem Einrichten gibt es noch keine.
    NEEDRUNS[sicherung]=540
  fi
}

OOM_PATTERN='Out of memory|Killed process|oom-kill|oom_reaper'

# Neustart des ganzen Servers und Speichermangel-Abschüsse des Kernels.
check_boot() {
  [ "$MODE" = "pruefen" ] || return 0
  local id last_id since lines
  id="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
  last_id="$(cat "$STATE_DIR/boot-id" 2>/dev/null || true)"
  if [ -n "$id" ] && [ -n "$last_id" ] && [ "$id" != "$last_id" ]; then
    EVTITLE+=("Server neu gestartet")
    EVENTS+=("Der ganze Server wurde neu gestartet (laufend seit $(uptime -s 2>/dev/null || echo "unbekannt")). Ein Neustart nach Sicherheitsupdates ist um 04:00 gewollt; zu anderen Zeiten spricht er für einen Absturz oder einen Eingriff des Anbieters.")
    if command -v journalctl >/dev/null; then
      lines="$(journalctl -k -b -1 --no-pager -q 2>/dev/null | grep -E "$OOM_PATTERN" | tail -n 3 | cut -c1-200)"
      [ -n "$lines" ] && { EVTITLE+=("Speichermangel vor dem Neustart"); EVENTS+=("Im Protokoll vor dem Neustart meldet der Kernel Speichermangel:"$'\n'"$lines"); }
    fi
  fi
  [ -n "$id" ] && printf '%s\n' "$id" > "$STATE_DIR/boot-id"

  since="$(cat "$STATE_DIR/last-run" 2>/dev/null || true)"
  date +%s > "$STATE_DIR/last-run"
  if [ -n "$since" ] && [ "$id" = "$last_id" ] && command -v journalctl >/dev/null; then
    lines="$(journalctl -k --since "@$since" --no-pager -q 2>/dev/null | grep -E "$OOM_PATTERN" | tail -n 3 | cut -c1-200)"
    [ -n "$lines" ] && { EVTITLE+=("Speichermangel: Prozess beendet"); EVENTS+=("Das System hat wegen Speichermangel Prozesse beendet:"$'\n'"$lines"); }
    # earlyoom (deploy/oom-schutz.sh) greift früher ein als der Kernel.
    lines="$(journalctl -u earlyoom --since "@$since" --no-pager -q 2>/dev/null | grep -E 'sending SIG(TERM|KILL)|low memory' | tail -n 3 | cut -c1-200)"
    [ -n "$lines" ] && { EVTITLE+=("Speicherschutz hat eingegriffen"); EVENTS+=("Der Speicherschutz (earlyoom) hat einen Prozess beendet, damit der Server nicht einfriert:"$'\n'"$lines"$'\n'"Docker startet Container von selbst neu; prüfe mit docker compose ps."); }
  fi
}

# Was gerade an Wartung läuft — erklärt oft, warum der Speicher knapp ist.
maintenance_line() {
  local found="" pat
  for pat in "deploy/backup.sh" "docker-updates.sh" "compose.* build" "buildkitd" "unattended-upgrade" "apt-get" "dpkg"; do
    pgrep -f "$pat" >/dev/null 2>&1 && found+="${found:+, }$pat"
  done
  [ -n "$found" ] && echo "Läuft gerade: $found"
}

# --- Zusammenfassung für den Mailtext ---------------------------------------
summary() {
  echo "Stand $(date '+%d.%m.%Y %H:%M:%S') auf $HOST"
  echo
  echo "$RAM_LINE"; echo "$SWAP_LINE"; echo "$CPU_LINE"
  printf '%s' "$DISK_LINES"
  [ -n "$DOCKER_LINE" ] && printf '%s' "$DOCKER_LINE"
  echo "$HEALTH_LINE"
  maintenance_line
  if command -v systemctl >/dev/null; then
    if systemctl is-active --quiet earlyoom 2>/dev/null; then echo "Speicherschutz (earlyoom): aktiv"
    else echo "Speicherschutz (earlyoom): NICHT aktiv — einrichten mit: sudo deploy/oom-schutz.sh"; fi
  fi
  echo "Prozesse: $(ps -e --no-headers 2>/dev/null | wc -l)"
  local crashes
  crashes="$(ls -1 /var/crash/*.crash 2>/dev/null | wc -l)"
  [ "$crashes" -gt 0 ] && echo "Absturzberichte in /var/crash: $crashes (ls -la /var/crash)"
  echo
  echo "Die grössten Speicherverbraucher:"
  ps -eo rss,args --sort=-rss 2>/dev/null | head -n 7 | awk 'NR>1 {rss=$1; $1=""; printf "  %5d MB %s\n", rss/1024, substr($0, 1, 100)}'
  if command -v docker >/dev/null; then
    local stats
    stats="$(timeout 20 docker stats --no-stream --format '  {{.Name}}: {{.MemUsage}} Speicher, {{.CPUPerc}} CPU' 2>/dev/null)"
    [ -n "$stats" ] && { echo; echo "Docker-Container:"; echo "$stats"; }
  fi
}

label() {
  case "${1%%:*}" in
    ram) echo "Arbeitsspeicher" ;;
    swap) echo "Auslagerungsspeicher" ;;
    cpu) echo "Prozessor-Auslastung" ;;
    disk) echo "Festplatte ${1#*:}" ;;
    inode) echo "Dateieinträge (Inodes) auf ${1#*:}" ;;
    container) echo "Container ${1#*:}" ;;
    health) echo "Erreichbarkeit der Anwendung" ;;
    healthslow) echo "Antwortzeit der Anwendung" ;;
    load) echo "Systemlast" ;;
    sicherung) echo "Datenbank-Sicherung" ;;
    *) echo "$1" ;;
  esac
}

# --- Selbstheilung ----------------------------------------------------------
heal() {
  [ "$HEAL" = "aus" ] && return 0
  command -v docker >/dev/null || return 0
  local updating=0
  pgrep -f 'docker-updates.sh' >/dev/null 2>&1 && updating=1

  # 2) Überlastenden Build abbrechen
  local bf="$STATE_DIR/build-bad" n=0
  if [ "$updating" -eq 1 ] && [ -n "$RAM_PCT" ] && [ "$RAM_PCT" -lt "$HEAL_BUILD_RAM_PCT" ] && [ "$PER_CORE" -ge "$LOAD_PER_CORE_MAX" ]; then
    [ -f "$bf" ] && n="$(cat "$bf")"
    n=$(( n + 1 )); echo "$n" > "$bf"
    if [ "$n" -ge 2 ]; then
      # Zuerst das Skript (damit es nicht mit "up -d" weitermacht), dann den Build.
      pkill -TERM -f 'docker-updates.sh' 2>/dev/null
      pkill -TERM -f 'compose.* build' 2>/dev/null
      rm -f "$bf"
      EVTITLE+=("Build abgebrochen")
      EVENTS+=("Selbstheilung: Das wöchentliche Update (docker-updates.sh) wurde abgebrochen, weil der Server überlastet war (nur ${RAM_PCT} % RAM frei, Last pro Kern ${PER_CORE}). Die Website bleibt auf der bisherigen Version; der nächste Versuch ist am nächsten Sonntag. Tipp: Swap einrichten (deploy/swap-einrichten.sh).")
      log "Selbstheilung: Update-Build abgebrochen"
    fi
  else
    rm -f "$bf"
  fi

  # 1) Hängende App neu starten. Einen angehaltenen Container nicht: das hat
  # jemand von Hand getan. Ausser der letzte Neustart von hier blieb auf halbem
  # Weg stecken — dann haben wir ihn selbst angehalten.
  [ "$APP_STATUS" = "running" ] || [ -f "$STATE_DIR/heal-halb" ] || return 0
  [ "$HEALTH_CODE" = "429" ] && return 0
  if [ -n "${PROBLEM[health]+x}" ] && [ -f "$STATE_DIR/p-health" ] && [ "$updating" -eq 0 ]; then
    local runs
    read -r runs _ < "$STATE_DIR/p-health"
    if [ "$runs" -ge "$HEAL_APP_RUNS" ]; then
      if [ "$HEALTH_CODE" = "503" ]; then
        # Die App läuft, kommt aber nicht an die Datenbank — Neustart der App hilft nicht.
        [ ! -f "$STATE_DIR/heal-note-503" ] && {
          touch "$STATE_DIR/heal-note-503"
          EVTITLE+=("App meldet Datenbankfehler")
          EVENTS+=("Selbstheilung: Ein Neustart der App würde nicht helfen, darum wurde nichts neu gestartet. $HEALTH_503")
        }
        return 0
      fi
      local hf="$STATE_DIR/heal-app" recent last
      recent="$(awk -v n="$NOW" 'n - $1 < 86400' "$hf" 2>/dev/null | wc -l)"
      last="$(tail -n1 "$hf" 2>/dev/null || echo 0)"; [ -n "$last" ] || last=0
      if [ "$recent" -ge "$HEAL_APP_PER_DAY" ]; then
        [ ! -f "$STATE_DIR/heal-note-limit" ] && {
          touch "$STATE_DIR/heal-note-limit"
          EVTITLE+=("Selbstheilung pausiert")
          EVENTS+=("Die App wurde heute schon ${recent}-mal automatisch neu gestartet und antwortet weiter nicht. Die Selbstheilung pausiert — bitte nachsehen: docker compose logs --tail 100 app")
        }
      elif [ $(( NOW - last )) -ge $(( HEAL_COOLDOWN_MIN * 60 )) ]; then
        echo "$NOW" >> "$hf"
        touch "$STATE_DIR/heal-halb"
        if timeout 120 docker compose restart app >> "$LOG" 2>&1; then
          rm -f "$STATE_DIR/heal-halb"
          EVTITLE+=("App neu gestartet")
          EVENTS+=("Selbstheilung: Die App hat ${runs} Läufe in Folge nicht geantwortet (Status $HEALTH_CODE) und wurde neu gestartet. Antwortet sie danach weiter nicht, folgt der nächste Versuch frühestens in ${HEAL_COOLDOWN_MIN} Minuten (höchstens ${HEAL_APP_PER_DAY} pro Tag).")
          log "Selbstheilung: App neu gestartet"
        else
          EVTITLE+=("Neustart der App fehlgeschlagen")
          EVENTS+=("Selbstheilung: Der Neustart der App (docker compose restart app) ist fehlgeschlagen — Einzelheiten in $LOG.")
          log "Selbstheilung: Neustart der App fehlgeschlagen"
        fi
      fi
    fi
  else
    rm -f "$STATE_DIR/heal-note-503" "$STATE_DIR/heal-note-limit"
  fi
}

# --- Ablauf -----------------------------------------------------------------
RAM_PCT=""; CPU_PCT=""; HEALTH_T=""; HEALTH_CODE=""; PER_CORE=0; HEALTH_503=""; APP_STATUS=""
RAM_LINE=""; SWAP_LINE=""; CPU_LINE=""; DISK_LINES=""; DOCKER_LINE=""; HEALTH_LINE=""

if [ "$MODE" != "status" ]; then
  # Ohne Empfänger lassen sich keine Mails verschicken; geprüft und geheilt
  # wird trotzdem, das Ergebnis steht im Protokoll.
  if [ -z "$ALERT_EMAIL" ] && [ "$MODE" != "pruefen" ]; then
    [ "$MODE" = "melden" ] && log "Nicht gemeldet (ALERT_EMAIL fehlt in .env): ${2:-}"
    echo "ALERT_EMAIL fehlt in .env — bitte dort die Empfängeradresse eintragen." >&2
    exit 1
  fi
  mkdir -p "$STATE_DIR" 2>/dev/null || { echo "Kann $STATE_DIR nicht anlegen (mit sudo ausführen?)" >&2; exit 1; }
fi
if [ "$MODE" = "melden" ]; then
  title="${2:?Titel fehlt}"; text="$(cat)"
  if send_mail "Server $HOST: $title" "$text"$'\n\n'"Stand $(date '+%d.%m.%Y %H:%M:%S') auf $HOST"; then
    log "Meldung gesendet: $title"; exit 0
  fi
  log "Senden fehlgeschlagen, folgt beim nächsten Lauf: $title"
  queue_event "$title" "$title: $text" "$QUEUE"
  exit 1
fi
if [ "$MODE" = "status" ]; then
  STATE_DIR="$(mktemp -d /tmp/driveonpoint-status.XXXXXX)" || exit 1
elif [ "$MODE" = "pruefen" ] && command -v flock >/dev/null; then
  # Nie zwei Prüfläufe gleichzeitig: ein hängender Lauf blockiert den nächsten
  # nicht, aber es stapeln sich auch keine.
  exec 9>"$STATE_DIR/lock"
  flock -n 9 || { log "Vorheriger Lauf läuft noch — übersprungen."; exit 0; }
fi

check_ram; check_cpu; check_disk; check_docker; check_health; check_backup; check_boot

ausgesetzt() { case "$1" in container:*|health|healthslow) wartung_aktiv ;; *) false ;; esac; }
if wartung_aktiv; then
  HEALTH_LINE+=$'\n'"Wartung angekündigt ($WARTUNG_DATEI): Container und Erreichbarkeit werden nicht gemeldet."
  for key in "${!PROBLEM[@]}"; do ausgesetzt "$key" && unset "PROBLEM[$key]"; done
fi

if [ "$MODE" = "status" ]; then
  summary
  if [ "${#PROBLEM[@]}" -gt 0 ]; then
    echo; echo "PROBLEME:"
    for k in "${!PROBLEM[@]}"; do echo "  - ${PROBLEM[$k]}"; done
  else
    echo; echo "Keine Probleme."
  fi
  case "$STATE_DIR" in /tmp/driveonpoint-status.*) rm -rf "$STATE_DIR" ;; esac
  exit 0
fi

if [ "$MODE" = "test" ]; then
  if send_mail "Testmail der Serverüberwachung ($HOST)" "$(printf 'Diese Mail zeigt, dass die Serverüberwachung Mails verschicken kann.\n\n'; summary)"; then
    echo "Testmail an $ALERT_EMAIL gesendet."; log "Testmail gesendet"
    exit 0
  fi
  echo "Senden fehlgeschlagen — Einzelheiten in $LOG" >&2; exit 1
fi

# Eine Zeile pro Lauf ins Protokoll: so lässt sich nach einer Störung
# nachlesen, was in den Stunden davor passiert ist (Speicher, Last, Antwortzeit,
# grösster Prozess) — auch wenn nichts gemeldet wurde.
log "verlauf ram_frei=${RAM_PCT}% last=${load_now:-$(cut -d' ' -f1 /proc/loadavg)} cpu=${CPU_PCT}% prozesse=$(ps -e --no-headers 2>/dev/null | wc -l) antwort=${HEALTH_T} gross=$(ps -eo rss,comm --sort=-rss 2>/dev/null | awk 'NR==2 {printf "%s:%dMB", $2, $1/1024}')"

NOW="$(date +%s)"
REPEAT=$(( REPEAT_HOURS * 3600 ))
declare -a NEW=() REPEATED=() GONE=() SUBJ=()

# Bestehende Probleme: Zähler hochzählen, bei Bedarf melden
for key in "${!PROBLEM[@]}"; do
  f="$STATE_DIR/p-${key//[^A-Za-z0-9]/_}"
  count=0; alerted=0
  [ -f "$f" ] && read -r count alerted _ < "$f"
  count=$(( count + 1 ))
  need="${NEEDRUNS[$key]:-1}"
  if [ "$count" -ge "$need" ]; then
    if [ "$alerted" -eq 0 ]; then NEW+=("${PROBLEM[$key]}"); SUBJ+=("${TITLE[$key]:-$key}"); alerted="$NOW"
    elif [ $(( NOW - alerted )) -ge "$REPEAT" ]; then REPEATED+=("${PROBLEM[$key]}"); SUBJ+=("${TITLE[$key]:-$key}"); alerted="$NOW"; fi
  fi
  printf '%s %s %s\n' "$count" "$alerted" "$key" > "$f"
done

# Verschwundene Probleme: Entwarnung, falls gemeldet
for f in "$STATE_DIR"/p-*; do
  [ -e "$f" ] || continue
  read -r count alerted key < "$f"
  ausgesetzt "$key" && continue   # nicht behoben, nur gerade nicht geprüft
  if [ -z "${PROBLEM[$key]+x}" ]; then
    [ "$alerted" -gt 0 ] && GONE+=("$key")
    rm -f "$f"
  fi
done

heal
[ -n "$ALERT_EMAIL" ] && load_events

if [ "${#NEW[@]}" -gt 0 ] || [ "${#REPEATED[@]}" -gt 0 ] || [ "${#EVENTS[@]}" -gt 0 ]; then
  body=""
  if [ "${#NEW[@]}" -gt 0 ]; then body+="Neu aufgetreten:"$'\n'; for t in "${NEW[@]}"; do body+="  - $t"$'\n'; done; body+=$'\n'; fi
  if [ "${#REPEATED[@]}" -gt 0 ]; then body+="Besteht weiterhin:"$'\n'; for t in "${REPEATED[@]}"; do body+="  - $t"$'\n'; done; body+=$'\n'; fi
  if [ "${#EVENTS[@]}" -gt 0 ]; then body+="Ereignisse:"$'\n'; for t in "${EVENTS[@]}"; do body+="  - $t"$'\n'; done; body+=$'\n'; fi
  body+="$(summary)"
  SUBJ+=("${EVTITLE[@]}")
  subject="Server $HOST: ${SUBJ[0]}"
  [ "${#SUBJ[@]}" -gt 1 ] && subject+=" (+$(( ${#SUBJ[@]} - 1 )) weitere)"
  if [ -z "$ALERT_EMAIL" ]; then log "Nicht gemeldet (ALERT_EMAIL fehlt in .env): $subject"
  elif send_mail "$subject" "$body"; then log "Warnung gesendet: $subject"; rm -f "$QUEUE.aktiv"; else
    log "Senden der Warnung fehlgeschlagen: $subject"
    save_events
    # Zähler zurücksetzen, damit beim nächsten Lauf erneut versucht wird.
    for f in "$STATE_DIR"/p-*; do [ -e "$f" ] || continue; read -r c _ k < "$f"; printf '%s 0 %s\n' "$c" "$k" > "$f"; done
  fi
fi

if [ "${#GONE[@]}" -gt 0 ] && [ -n "$ALERT_EMAIL" ]; then
  body="Folgendes hat sich wieder normalisiert:"$'\n'
  for k in "${GONE[@]}"; do body+="  - $(label "$k")"$'\n'; done
  body+=$'\n'"$(summary)"
  if send_mail "Server $HOST: wieder in Ordnung" "$body"; then log "Entwarnung gesendet"; else
    log "Senden der Entwarnung fehlgeschlagen, folgt beim nächsten Lauf"
    for k in "${GONE[@]}"; do queue_event "Wieder in Ordnung: $(label "$k")" "Wieder in Ordnung: $(label "$k")" "$QUEUE"; done
  fi
fi
exit 0
