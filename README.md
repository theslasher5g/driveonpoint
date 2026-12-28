# Drive on Point

Website und Terminverwaltung einer Schweizer Fahrschule. Öffentliche Seiten,
Online-Buchung für Fahrstunden, VKU und Nothelferkurs, sowie ein interner
Bereich, in dem Mitarbeitende Kalender, Verfügbarkeit, Preise und Aktionen
pflegen.

Läuft vollständig in Docker auf einem eigenen Server. Keine fremden Dienste,
keine Tracker, keine Daten im Ausland.

---

## Was drin ist

**Öffentlich** — Startseite mit dem nächsten tatsächlich freien Termin,
Fahrstunden, Verkehrskundeunterricht, Nothelferkurs, Preise, Ausbildungsweg,
Über uns, Kontakt, Buchung, Impressum, Datenschutz, AGB.

**Buchung** — Angebot wählen, freien Termin aus dem Kalender der Mitarbeitenden
wählen, Name, Mailadresse und Telefonnummer angeben. Danach kommt eine Mail
mit einem Bestätigungslink (Double-Opt-In): der Termin ist bis dahin eine
Stunde lang reserviert und wird erst mit dem Klick verbindlich. Dann geht
die Bestätigung mit Absagelink und Kalenderdatei (.ics) raus, und rund einen
Tag vor dem Termin eine Erinnerung. Absagen funktioniert ohne Konto. Im Team
erfasste Termine sind sofort verbindlich. Nach einem Termin lässt er sich im
Kalender als „nicht erschienen“ markieren; die Buchhaltung führt ihn dann
wie eine kurzfristige Absage als verrechenbaren Ausfall.

**Team-Bereich** unter `/team`, verlinkt unauffällig im Fussbereich:

| Rolle | Darf |
|---|---|
| Administration | alles, inklusive Konten und Rollen |
| Leitung | Kalender aller Mitarbeitenden, Preise, Rabattaktionen |
| Fahrlehrer | Kalender ansehen, eigene Verfügbarkeit pflegen, eigene Termine als bezahlt markieren |

**Werkzeuge für den Alltag** im Team-Bereich:

- **Übersicht** — der laufende oder nächste Termin zuoberst, mit Anruf, SMS
  „10 Minuten später“ und „nicht erschienen“. Die SMS öffnet sich auf dem
  eigenen Telefon und geht von der eigenen Nummer aus; die Website
  verschickt keine.
- **Ausbildungskarten** — eine Karte je Fahrschülerin und Fahrschüler, wie sie
  Art. 15 der Fahrlehrerverordnung verlangt: Lektionen mit Datum und Zeit,
  Ausbildungsstand, Prüfungen. Fahrstunden und VKU aus dem Kalender kommen
  von selbst dazu, erkannt an Name plus Telefonnummer oder Mailadresse.
  Früheres und Theorie lässt sich nachtragen, die Karte drucken. Angelegt
  wird sie vom täglichen Aufräumlauf in der Nacht nach der ersten Fahrstunde,
  auf Wunsch mit einem Tipp auch sofort. Gibt es schon eine ähnliche Karte
  (gleicher Name, gleiche Nummer oder Mailadresse, etwa bei Geschwistern),
  entscheidet das Team; diese Personen stehen zuoberst in der Liste. Von Hand
  gelöschte Karten kommen erst nach einer neuen Fahrstunde wieder.
  Fahrlehrer sehen ihre eigenen Karten und jene, bei denen sie selbst eine
  Stunde haben. Die Lernziele stehen in `src/lib/training-plan.ts`.
- **Wochenblatt** — erteilter Unterricht pro Tag und Woche in Minuten, wie ihn
  Art. 15 der Fahrlehrerverordnung verlangt. Wird aus Kalender und Karten
  berechnet, enthält keine Namen der Kundschaft und lässt sich für bis zu zwei
  Jahre auf einmal drucken. Meldet Tage über neun und über elf Stunden Praxis
  (Art. 14). Nicht enthalten: die Gesamtarbeitszeitkontrolle für Angestellte.
- **Kundensuche** — nach Name, Telefonnummer oder Referenz. Findet, was
  noch nicht gelöscht ist (zwei Jahre). Fahrlehrer sehen dort nur
  ihre eigenen Termine.
- **Zahlungen** — alle erbrachten Termine und verrechenbaren Ausfälle, die
  noch nicht bezahlt sind. Ein Tipp auf die Zahlungsart hakt ab. Beträge
  ändern und Ausfälle erlassen kann nur, wer den Kalender verwaltet. Beim
  ersten Einsatz gilt alles Vergangene als offen: die Administration hakt es
  mit „Alte Termine auf einmal abhaken“ gesammelt ab.
- **Jemand fällt aus** (Knopf im Kalender) — alle Termine einer Person für
  einen oder mehrere Tage: Vertretung einteilen oder absagen. Zeigt am
  Schluss, wen man noch anrufen muss, weil keine Mail rausging.
- **Mail bei Änderungen** — wird ein Termin gebucht, abgesagt oder
  verschoben, bekommt die Fahrlehrperson eine kurze Mail mit Vornamen und
  Zeit, ausser sie hat es selbst getan. Jede Person schaltet das unter „Mein Konto“ selbst aus.

---

## Erste Inbetriebnahme

Vorausgesetzt: ein Server mit Docker und Docker Compose. Domain, Reverse
Proxy und Mailversand kommen **nicht** hier — die brauchst du erst, wenn die
Seite öffentlich gehen soll. Zum ersten Aufsetzen und Testen genügt das:

```bash
git clone <dieses Repository> driveonpoint
cd driveonpoint

cp .env.example .env
# Vier Geheimnisse erzeugen und in die .env eintragen:
openssl rand -base64 48   # POSTGRES_PASSWORD
openssl rand -base64 48   # SESSION_SECRET
openssl rand -base64 48   # CAPTCHA_SECRET
openssl rand -base64 48   # CRON_SECRET
# Dazu SEED_ADMIN_EMAIL und SEED_ADMIN_PASSWORD (mindestens 12 Zeichen).
# APP_URL, MAIL_DOMAIN und Google können vorerst leer bleiben — siehe unten.

docker compose up -d --build
docker compose logs -f app     # bis „Administrationskonto für … angelegt“ erscheint
```

Das startet nur `db` und `app`, nicht den Mail-Container — der ist ein
eigenes Compose-Profil und wird absichtlich übersprungen, solange keine
Domain für den Versand eingerichtet ist (siehe
[Mailversand](#mailversand)). Buchungen funktionieren auch ohne ihn, nur
ohne Bestätigungsmail.

Mehr ist zum Starten nicht nötig. Beim Hochfahren spielt die Anwendung die
Migrationen ein, legt die Angebote an und erzeugt beim allerersten Mal das
Administrationskonto aus `SEED_ADMIN_EMAIL` und `SEED_ADMIN_PASSWORD`.
Danach beide `SEED_ADMIN_*`-Zeilen in der `.env` **leeren** und
`docker compose up -d` erneut ausführen.

> Die Migration liegt vorgeneriert unter `drizzle/`. Bei Schemaänderungen
> `npm run db:generate` ausführen und die neue Datei mit einchecken — der
> Start spielt sie dann von selbst ein.

### Erster Blick, bevor eine Domain steht

Der Container hört nur auf `127.0.0.1` des Servers, nicht nach aussen — das
ist Absicht, siehe [Reverse Proxy](#reverse-proxy). Um vom eigenen Rechner
aus kurz hineinzuschauen, tunnle den Port per SSH, statt ihn am Server zu
öffnen:

```bash
ssh -L 3000:127.0.0.1:3000 dein-nutzer@dein-server
```

Danach ist die Seite unter `http://localhost:3000` auf dem eigenen Rechner
erreichbar, Tunnel offen lassen. Mit `APP_URL=http://localhost:3000` (der
Standardwert) meldet sich auch der Team-Bereich an: die Anwendung erkennt an
der fehlenden `https://`-Adresse, dass noch kein TLS davorsteht, und
verzichtet in diesem Fall auf das `Secure`-Attribut am Sitzungs-Cookie —
sonst würde der Browser es über reines HTTP gar nicht erst annehmen. Sobald
`APP_URL` auf eine `https://`-Adresse zeigt, greift der Schutz automatisch
wieder.

### Domain auf den Server zeigen lassen

Bei Infomaniak (oder jedem anderen Registrar) in der DNS-Verwaltung der
Domain einen `A`-Eintrag setzen: Name `@` (oder leer, je nach Oberfläche),
Wert die öffentliche IPv4-Adresse des Servers, auf dem `docker compose`
läuft. Für `www.driveonpoint.ch` zusätzlich einen `CNAME` auf
`driveonpoint.ch`, falls diese Adresse ebenfalls erreichbar sein soll. Die
Änderung braucht meist einige Minuten bis wenige Stunden, bis sie überall
gilt.

Das setzt einen Server mit öffentlicher IP voraus, auf dem diese Anwendung
bereits läuft (siehe [Erste Inbetriebnahme](#erste-inbetriebnahme)) — ein
reiner Domain-Kauf bei Infomaniak allein reicht nicht, die Domain muss auf
einen laufenden Server zeigen.

### Reverse Proxy

Der Reverse Proxy (Caddy) ist Teil von `docker-compose.yml` — keine
zusätzliche Installation auf dem Server nötig. Er holt sein
TLS-Zertifikat automatisch bei Let's Encrypt, sobald `SITE_ADDRESS` in der
`.env` auf die echte Domain zeigt und diese per DNS bereits auf den Server
verweist (siehe oben):

```
SITE_ADDRESS=driveonpoint.ch
APP_URL=https://driveonpoint.ch
```

und `docker compose up -d --build` erneut ausführen. Ohne `SITE_ADDRESS`
(Standardwert `:80`) hört Caddy nur auf Port 80 ohne TLS — genügt zum
ersten Testen, siehe [Erster Blick, bevor eine Domain
steht](#erster-blick-bevor-eine-domain-steht).

**www:** Mit `WWW_ADDRESS=www.driveonpoint.ch` in der `.env` leitet Caddy
`www.` dauerhaft (301) auf die Hauptadresse um — Suchmaschinen kennen so nur
eine Version der Seite. Dafür muss der `CNAME` für `www` bestehen (siehe
oben), sonst kann Caddy kein Zertifikat holen und meldet Fehler im
Protokoll; die Hauptseite läuft trotzdem. Ohne den Eintrag in der `.env`
bleibt die Umleitung aus.

Das Sitzungs-Cookie bekommt ab jetzt automatisch das `Secure`-Attribut,
ohne dass sonst etwas geändert werden muss.

Wichtig: `TRUST_PROXY_HOPS` muss der Anzahl Proxys entsprechen. Bei einem
einzelnen Caddy oder nginx ist das `1`. Ein zu hoher Wert lässt sich mit einem
gefälschten `X-Forwarded-For` ausnutzen, um Sperren zu umgehen.

### Serverpflege: automatische Updates und Aufräumlauf

Die wiederkehrenden Aufgaben, alle unter `deploy/`. Einmalig einrichten,
laufen danach von selbst:

```bash
sudo deploy/server-updates.sh   # Sicherheitsupdates des Betriebssystems
sudo deploy/install-cron.sh     # Sicherung, Aufräumlauf, Updates, Überwachung als Cron
```

**`server-updates.sh`** richtet `unattended-upgrades` ein (Debian/Ubuntu):
Sicherheitspatches des Betriebssystems werden automatisch eingespielt, ein
nötiger Neustart passiert nachts um vier — danach starten die Container von
selbst wieder, weil jeder Dienst in `docker-compose.yml` `restart:
unless-stopped` gesetzt hat. Nur die Sicherheits-Paketquelle ist aktiviert,
keine sonstigen Aktualisierungen. Protokoll unter
`/var/log/unattended-upgrades/`.

**`install-cron.sh`** trägt sechs Zeilen in die crontab von root ein:

| Wann | Skript | Macht |
|---|---|---|
| stündlich, :07 | `deploy/stuendlich.sh` | Verschickt die Erinnerungen vor dem Termin und vor jedem weiteren Kurstag, löscht Online-Buchungen, die nie bestätigt wurden, und Wartelisten vergangener Kurse; meldet Angebote, die nicht buchbar sind |
| täglich 03:17 | `deploy/aufraeumen.sh` | Löscht Kundendaten nach Ablauf der Frist, entfernt abgelaufene Sitzungen und alte Zähler ([Aufbewahrung](#rechtliches)) |
| täglich 03:27 | `deploy/backup.sh` | Sichert die Datenbank und prüft die Datei ([Sicherung](#sicherung)) |
| wöchentlich, So 04:30 | `deploy/docker-updates.sh` | Holt Sicherheitskorrekturen der Docker-Basisabbilder (siehe unten) |
| täglich 03:47 | `deploy/build-cache-leeren.sh` | Begrenzt den Docker-Build-Cache auf 2 GB (`KEEP_STORAGE`, die jüngsten Einträge bleiben); läuft gerade ein Build, wird übersprungen |
| alle 3 Minuten | `deploy/ressourcen.sh` | Überwacht Arbeitsspeicher, Prozessor, Festplatte und Container und mailt bei Problemen ([Serverüberwachung](#serverüberwachung)) |

Alle protokollieren nach `/var/log/driveonpoint-*.log`
(`install-cron.sh` richtet dafür auch gleich eine Log-Rotation ein). Läuft
etwas schief, zeigt sich das dort — ohne Mailversand-Einrichtung auf dem
Server verlässt sich nichts auf die stille Cron-Mail, die ohnehin oft
nirgendwo ankommt.

`docker-updates.sh` zieht `db` (Postgres) und `proxy` (Caddy) erneut in
derselben Version, aber mit dem, was seit dem letzten Pull an Patches
erschienen ist, und baut `app` mit `--pull` neu — das holt die aktuelle
`node:22-bookworm-slim`-Basis, während `npm ci` sich strikt an
`package-lock.json` hält. Es ändert sich also nur die Betriebssystemschicht
der Basis-Abbilder, nie der Anwendungscode: Ein `git pull` mit neuen
Funktionen bleibt bewusst eine manuelle Entscheidung, siehe [Wer was
ändert](#wer-was-ändert). Nutzt du den mitgelieferten Mail-Container
(`--profile mail`), wird er automatisch erkannt und mit aktualisiert.

Damit dabei wirklich kein neuer Programmcode mitkommt, vergleicht das Skript
eine Prüfsumme des Ordners mit der des laufenden Containers. Stimmen sie nicht
überein (nach `git pull` nicht neu gebaut, oder geänderte Dateien im Ordner),
wird der Lauf übersprungen und per Mail gemeldet. Einmal
`docker compose up -d --build` bringt beides wieder zusammen. Vor dem Update
wird die Datenbank gesichert; antwortet die Anwendung danach nicht, kommen die
bisherigen Abbilder zurück, ebenfalls mit Mail.

Nach einem Update der Website, das an `deploy/` etwas geändert hat, führst du
`sudo deploy/install-cron.sh` noch einmal aus. Es ersetzt die alten Zeilen.

Von Hand ausführen und sofort das Ergebnis sehen:

```bash
sudo deploy/stuendlich.sh && sudo tail -5 /var/log/driveonpoint-stuendlich.log
sudo deploy/aufraeumen.sh && sudo tail -5 /var/log/driveonpoint-aufraeumen.log
sudo deploy/docker-updates.sh && sudo tail -20 /var/log/driveonpoint-docker-updates.log
```

### Serverüberwachung

`deploy/ressourcen.sh` läuft alle 3 Minuten direkt auf dem Server (nicht
in der Anwendung — eine abgestürzte Anwendung kann sich nicht selbst
melden) und schickt von `inbox@driveonpoint.ch` eine Mail an `ALERT_EMAIL`
aus der `.env`. Dort die Empfängeradresse eintragen, am besten bei einem
anderen Anbieter als dem eigenen Mailserver:

```bash
# in .env
ALERT_EMAIL=deine-adresse@beispiel.ch
sudo deploy/install-cron.sh        # trägt die Überwachung ein (falls noch nicht geschehen)
sudo deploy/ressourcen.sh test     # schickt sofort eine Testmail
sudo deploy/ressourcen.sh status   # zeigt die aktuellen Werte, ohne etwas zu senden
```

Gemeldet wird, wenn

| Was | Schwelle |
|---|---|
| Arbeitsspeicher | weniger als 12 % frei |
| Auslagerungsspeicher (Swap) | mehr als 50 % belegt |
| Prozessor | 3 Läufe in Folge (~9 Minuten) über 90 % |
| Festplatte (jedes Dateisystem, auch Inodes) | über 85 % belegt (Inodes: 90 %) |
| Container `app`, `db`, `proxy` | laufen nicht — oder wurden seit dem letzten Lauf neu gestartet (mit Hinweis, ob wegen Speichermangel) |
| Anwendung | `/api/health` antwortet 2 Läufe in Folge nicht oder braucht länger als 5 Sekunden |
| Systemlast | 2 Läufe in Folge mehr als 4 pro Prozessorkern — typisch bei Speichermangel, wenn der Server ständig auslagert und „steht“, obwohl noch alles läuft |
| Neustart des ganzen Servers | einmalig, mit Hinweis auf Speichermangel im Kernel-Protokoll davor |
| Speichermangel im Kernel | einmalig, mit dem betroffenen Prozess („Killed process …“) |
| Datenbank-Sicherung | die jüngste ist älter als 26 Stunden |

Pro Problem kommt eine Mail beim Auftreten, eine Erinnerung alle 6 Stunden,
solange es besteht, und eine Entwarnung am Ende. Jede Mail enthält die
aktuellen Werte, die grössten Speicherverbraucher (mit vollem Aufruf, damit
klar ist, was hinter „node“ steckt), laufende Wartung wie Build oder
Systemupdates und die Auslastung der Container. Die Schwellen stehen oben im Skript und lassen sich per
Umgebungsvariable überschreiben (`RAM_MIN_AVAILABLE_PCT`, `DISK_MAX_PCT`, …).
Protokoll: `/var/log/driveonpoint-ressourcen.log`.

**Selbstheilung** (jede Aktion kommt per Mail, abschaltbar mit
`SELBSTHEILUNG=aus` in der `.env`):

- Antwortet die App 3 Läufe in Folge nicht (~9 Minuten), wird nur der
  Container `app` neu gestartet — höchstens einmal pro Stunde und 3-mal pro
  Tag. Danach pausiert die Selbstheilung, und du bekommst eine Mail, dass
  jemand nachsehen muss. Antwortet die App mit „Datenbank nicht erreichbar“
  (503), wird nichts neu gestartet, weil das nichts bringen würde.
- Läuft das wöchentliche Update, während weniger als 5 % RAM frei sind und
  der Server überlastet ist (2 Läufe in Folge), wird der Build abgebrochen.
  Die Website bleibt auf der bisherigen Version, der nächste Versuch ist am
  nächsten Sonntag. Das hätte den Vorfall vom 15.11. abgekürzt.
- Nie automatisch: den ganzen Server neu starten, die Datenbank neu starten
  oder andere Prozesse beenden.

Vor geplanten Arbeiten die Meldungen und Neustarts aussetzen (gilt höchstens
24 Stunden):

```bash
sudo touch /var/lib/driveonpoint-monitor/wartung
sudo rm /var/lib/driveonpoint-monitor/wartung      # wenn fertig
```

Grenzen: Fällt der ganze Server aus, kann er nichts mehr mailen — dafür
den externen Monitor aus „Wenn etwas stillsteht“ nutzen. Läuft der Mailserver
(`--profile mail`) auf demselben Server, kommt eine Warnung nur an, solange
er selbst noch läuft.

### Speicher

Die Container haben Speichergrenzen (`docker-compose.yml`): `app` 1,5 GB
(davon höchstens 768 MB JavaScript-Heap), `db` 1 GB, `proxy` 256 MB. Wird
eine Grenze erreicht, startet nur dieser Container neu
(`restart: unless-stopped`) — der Rest des Servers läuft weiter, und die
[Serverüberwachung](#serverüberwachung) meldet den Neustart samt Hinweis auf
Speichermangel. Anpassen in der `.env`: `APP_MEM_LIMIT`, `APP_HEAP_MB`,
`DB_MEM_LIMIT`, `PROXY_MEM_LIMIT` (Vorgabe: siehe `docker-compose.yml`).
Empfohlen sind mindestens 2 GB RAM auf dem Server plus 2 GB Swap als
Puffer — einmalig einrichten mit `sudo deploy/swap-einrichten.sh`. Ohne
Swap gibt es keinen Spielraum: Der wöchentliche Build der App
(`docker-updates.sh`) braucht in der Spitze rund 1,4 GB, auf einem Server mit
2 GB RAM reicht das, um die Website lahmzulegen. Das Skript überspringt den
Build darum, wenn weniger als 1,6 GB (RAM + Swap) frei sind, und baut sonst
mit niedrigster Priorität und 40 Minuten Zeitlimit.

**Speicherschutz (`earlyoom`):** Einmalig `sudo deploy/oom-schutz.sh`. Der
Dienst beobachtet den Arbeitsspeicher und beendet rechtzeitig den grössten
Verbraucher — wenn weniger als 8 % RAM frei und mehr als die Hälfte des
Swaps belegt sind —, bevor der Server einfriert. Bevorzugt trifft es `node`
und `npm` (also den Build der App); die laufende App (`next-server`),
Docker, Datenbank, Webserver, SSH und die Sicherheitsdienste sind geschützt.
Docker startet beendete Container von selbst neu, und die
Serverüberwachung meldet jeden Eingriff per Mail („Speicherschutz hat
eingegriffen“). Das Skript braucht Netz für `apt` und wurde hier nur auf
Syntax geprüft; nach dem Einrichten kontrollieren mit `systemctl status
earlyoom`.

Zweiter Vorfall (So 15.11.2026): Der wöchentliche Build der App lief ab 04:00
auf einem 2-GB-Server ohne Swap mehr als zwei Stunden statt rund einer
Minute. Der Speicher war voll, `systemd-journald` stürzte ab, die
Systemlast stieg auf über 100, und die Website war kaum erreichbar, bis der
Build um 06:13 fertig war und die Container neu starteten. Gegenmittel:
Swap (`deploy/swap-einrichten.sh`) und die Speicherprüfung vor dem Build
(siehe oben). Die Serverüberwachung meldet Last und Antwortzeit seither auch
dann, wenn die Anwendung formal noch „läuft“.

Ein früherer Speicherüberlauf im laufenden Betrieb kam von den
Terminseiten (Startseite, `/buchen`): Die Zeitumrechnung legte pro Buchung und
Tag ein neues `Intl.DateTimeFormat` an. Das belegt nativen Speicher, den
Node nicht mitzählt — rund 20 MB pro Seitenaufruf, bei einigen hundert
Aufrufen mehrere GB. Behoben (ein gemeinsamer Formatter in `src/lib/time.ts`);
gemessen: 150 Seitenaufrufe zuvor +1,9 GB, jetzt +0,2 GB, und über 3000
Aufrufe unter Dauerlast bleibt der Server stabil.

### Bitte um Google-Bewertungen

Im Kalender gibt es bei vergangenen Terminen „Um Bewertung bitten“ und bei
Kursen „Ganzen Kurs um Bewertung bitten“. Die Mail geht nur an Kundschaft,
die bei der Buchung das freiwillige Häkchen gesetzt hat (eine solche Mail ist
Werbung, UWG Art. 3 Abs. 1 lit. o), und an jede Mailadresse höchstens einmal.

Dafür in der `.env` den Link zum Bewertungsformular eintragen:
`GOOGLE_REVIEW_URL=https://g.page/r/…` — im Google-Unternehmensprofil unter
„Rezensionen anfordern“ bzw. „Profil teilen“. Ohne Link sind die Menüpunkte
ausgeblendet.

### Wenn etwas stillsteht

Die Anwendung merkt selbst, wenn der Mailversand scheitert oder einer der
beiden Cron-Läufe ausbleibt (stündlich: länger als 3 Stunden, täglich:
länger als 30 Stunden) oder fehlschlägt. Dann:

- steht ein roter Hinweis oben in der Team-Übersicht (für Leitung und
  Administration) — der funktioniert auch, wenn gerade keine Mail rausgeht;
- geht eine Warnmail an `ALERT_EMAIL` aus der `.env` (leer: die
  Kontaktadresse der Website), höchstens alle 12 Stunden, und eine
  Entwarnung, sobald alles wieder läuft. Am besten eine Adresse bei einem
  anderen Anbieter als dem eigenen Mailserver;
- antwortet `https://deine-domain.ch/api/betrieb` mit Status 503 statt 200.

Die letzte Stelle ist für einen externen Monitor gedacht, etwa den
kostenlosen von [UptimeRobot](https://uptimerobot.com): dort diese Adresse
alle 5 Minuten prüfen lassen. Er meldet sich auch dann, wenn der ganze
Server ausgefallen ist — das kann die Anwendung selbst nicht.

### Wenn ein Angebot nicht buchbar ist

Der stündliche Lauf prüft jedes aktive Angebot: Findet die Kundschaft in
den nächsten 4 Wochen keinen einzigen freien Termin, geht eine Mail an
dieselbe Adresse (`ALERT_EMAIL`, sonst die Kontaktadresse). Sie sagt, woran
es liegt: niemand zugeteilt, keine Zeiten oder Kurstermine eingetragen, oder
alles ausgebucht bzw. durch Abwesenheiten blockiert; bei Kursen auch, wie
viele auf einer Warteliste stehen. Pro Lücke kommt eine Mail, solange sie
besteht höchstens einmal pro Woche.

---

## Mailversand

Standardmässig aus — ohne Domain lässt sich ohnehin keine Mail zustellen.
**Für Online-Buchungen ist der Mailversand aber Pflicht:** jede Buchung muss
über den Link in einer Mail bestätigt werden. Kann die Anwendung diese Mail
nicht verschicken, wird die Buchung sofort verworfen und das Formular zeigt
einen Hinweis mit der Telefonnummer. Im Team erfasste Termine funktionieren
auch ohne Mailversand.

Zwei Wege dahin — den mitgelieferten Postfix-Container selbst betreiben, oder
ein bestehendes Postfach bei einem Anbieter wie Infomaniak als Versandweg
benutzen. Für eine einzelne Fahrschule ist der zweite Weg deutlich weniger
Aufwand: kein eigener Mailserver, keine PTR-Einrichtung, und die
Zustellbarkeit hängt am Ruf des Anbieters statt am eigenen Server.

**Externes Postfach (z. B. Infomaniak kSuite) — empfohlen:**

1. In der `.env` `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` und `SMTP_PASS`
   eintragen — bei Infomaniak `SMTP_HOST=mail.infomaniak.com`,
   `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER`/`SMTP_PASS` wie im
   kSuite-Postfach eingerichtet (genauen Hostnamen in den
   kSuite-Mail-Einstellungen prüfen). `MAIL_FROM` und `MAIL_REPLY_TO` auf
   dasselbe Postfach setzen, etwa `DriveOnPoint <inbox@driveonpoint.ch>` —
   dann landet eine Antwort der Kundschaft direkt im selben Postfach, das
   ohnehin täglich geprüft wird.
2. `docker compose up -d --build` genügt — der mail-Container und
   `--profile mail` werden dann nicht gebraucht.

**Mitgelieferter Postfix-Container:**

1. In der `.env` `MAIL_DOMAIN`, `MAIL_HOSTNAME`, `MAIL_FROM` und
   `MAIL_REPLY_TO` eintragen.
2. Mit dem Profil starten, statt mit dem gewöhnlichen Befehl:
   ```bash
   docker compose --profile mail up -d --build
   ```
   (Jeder künftige Neustart braucht ebenfalls `--profile mail`, sonst bleibt
   der Mail-Container aus.)

Dieser Container sendet ausschliesslich und ist nur im internen Docker-Netz
erreichbar. Damit die Mails nicht im Spam landen, braucht die Domain drei
DNS-Einträge:

```bash
# DKIM-Schlüssel auslesen, nachdem der Container einmal gelaufen ist:
docker compose exec mail cat /etc/opendkim/keys/driveonpoint.ch/mail.txt
```

| Typ | Name | Wert |
|---|---|---|
| TXT | `@` | `v=spf1 ip4:<Server-IP> -all` |
| TXT | `mail._domainkey` | aus dem Befehl oben |
| TXT | `_dmarc` | `v=DMARC1; p=quarantine; rua=mailto:postmaster@driveonpoint.ch` |
| PTR | Server-IP | `mail.driveonpoint.ch` (beim Hoster setzen) |

Ohne PTR-Eintrag lehnen viele Anbieter die Mails ab.

Zum Entwickeln fängt Mailpit alles ab, Weboberfläche auf
`http://localhost:8025`:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile mail up
```

---

## Passwort vergessen

Auf der Anmeldeseite führt „Passwort vergessen?“ zu `/team/passwort-vergessen`.
Wer dort die Mailadresse seines Kontos eingibt, bekommt vom Absender aus
`MAIL_FROM` (Standard `inbox@driveonpoint.ch`) einen Link, mit dem er ein neues
Passwort festlegt.

- Die Seite antwortet immer gleich, ob es zur Adresse ein Konto gibt oder
  nicht; die Mail geht erst nach der Antwort raus.
- Der Link gilt 60 Minuten und nur einmal. In der Datenbank liegt nur sein
  Hash (`password_resets`); ein neuer Link entwertet ältere.
- Höchstens 5 Anfragen pro Stunde je Anschluss und 3 Mails pro Stunde je
  Adresse.
- Nach dem Zurücksetzen sind alle Sitzungen und gemerkten Browser des Kontos
  weg. MFA bleibt: wer es eingerichtet hat, braucht danach weiterhin den Code.
- Deaktivierte Konten bekommen keine Mail. Setzt die Administration ein
  Passwort zurück, verfallen offene Links.

## Zwei-Faktor-Authentifizierung (MFA)

Jede Person schaltet das selbst unter *Mein Konto* ein — keine Einrichtung
auf dem Server nötig. Ablauf: QR-Code mit einer Authenticator-App scannen
(Google Authenticator, Authy, 1Password oder jede andere, die den offenen
TOTP-Standard spricht), sechsstelligen Code bestätigen, acht
Wiederherstellungscodes einmalig notieren.

Läuft vollständig zwischen unserem Server und der App auf dem Gerät — es
wird nichts an einen fremden Dienst übertragen. Das Geheimnis liegt
verschlüsselt in der Datenbank (AES-256-GCM, Schlüssel aus `SESSION_SECRET`
abgeleitet), ein Datenbankleck allein reicht also nicht, um Codes zu
erzeugen. Wiederherstellungscodes werden nur als Hash gespeichert.

Beim Anmelden mit MFA gibt es nach dem Passwort noch keine echte Sitzung,
sondern nur ein signiertes, zehn Minuten gültiges Zwischen-Cookie, bis der
Code stimmt — ein gestohlenes Passwort allein reicht damit nicht.

**Browser merken.** Auf der Codeseite lässt sich „Diesen Browser 30 Tage
merken“ anhaken. In diesem Browser genügt danach bei der Anmeldung das
Passwort; der Browser selbst ist der zweite Faktor (Cookie `dop_browser`,
in der Datenbank nur als Hash). Das Passwort bleibt immer nötig, andere
Browser verlangen weiter den Code. Das Vertrauen fällt weg nach 30 Tagen,
bei einem Passwortwechsel, beim Zurücksetzen oder Ausschalten von MFA,
beim Deaktivieren des Kontos und mit *Mein Konto → Gemerkte Browser
vergessen*. Mit einem Wiederherstellungscode lässt sich kein Browser merken.

**Gerät verloren?** Mit einem Wiederherstellungscode kommt man selbst wieder
hinein (Eingabefeld auf der Codeseite, Format `xxxxx-xxxxx`). Sind auch die
weg, setzt die Administration unter *Mitarbeitende* das MFA der Person
zurück — das meldet sie auf allen Geräten ab, sie richtet es danach neu ein.

---

## Kalender in Google oder Apple einbinden

Jede Person findet unter **Mein Konto** einen persönlichen Link. In Google
Kalender unter „Andere Kalender → Per URL“ einfügen, in Apple Kalender über
„Ablage → Neues Kalenderabonnement“.

Das ist bewusst eine Einbahnstrasse: Termine der Fahrschule erscheinen im
privaten Kalender, aber private Einträge fliessen nicht zurück. Verfügbarkeit
wird weiterhin im Team-Bereich gepflegt.

Zwei Dinge sind dabei zu wissen. Erstens fragt Google abonnierte Kalender nur
alle paar Stunden ab — eine neue Buchung erscheint dort verzögert, im
Team-Kalender dieser Seite sofort. Zweitens enthält der Kalendereintrag
absichtlich nur Lektionsart und Kürzel, keine Kundendaten: sonst lägen Name und
Telefonnummer der Kundschaft bei Google.

Wer echte Zweiwegsynchronisation will — also auch private Google-Termine als
Abwesenheit berücksichtigt —, braucht die Google Calendar API mit OAuth. Das
ist möglich, bedeutet aber eine Google-Cloud-Registrierung, einen
Zustimmungsbildschirm pro Mitarbeitendem und eine Einwilligung nach DSGVO,
weil dann Termindaten zu Google fliessen. Dafür ist hier bewusst nichts
eingebaut.

---

## Wer was ändert

**Ohne Programmierkenntnisse, im Team-Bereich:**
Preise, Dauer, Plätze und Vorlaufzeit je Angebot; Rabattaktionen starten,
pausieren und löschen; Verfügbarkeit und Abwesenheiten; Konten, Rollen und
Passwörter; Termine absagen.

### Wie Angebote, Ermässigungen und Abos zusammenhängen

Buchbar sind vier Dinge: Nothilfekurs, Verkehrskundeunterricht,
Schnupperstunde und Fahrstunde. Jedes hat einen regulären Preis und
wahlweise einen ermässigten für Lehrlinge, Studierende und IV.

**Pakete und Abos** sind bewusst davon getrennt. Ein 10er-Abo ist ein Kauf,
kein Kalendertermin — es erscheint in der Preisliste, und die einzelnen
Lektionen daraus werden danach ganz normal als Fahrstunde gebucht. Bezahlt
wird ausserhalb der Website.

**Bei Kursen** gilt die Zeit des eingetragenen Kurstermins, nicht die
hinterlegte Dauer des Angebots: der Nothilfekurs kann ein ganzer Tag sein
oder zwei halbe. Ein Kurstermin kann **bis zu sechs Kurstage** haben, jeder
mit eigenem Datum und eigener Zeit, der letzte höchstens 35 Tage nach dem
ersten. Gebucht wird der Kurs als Ganzes; alle Tage stehen in Buchung, Mails,
Kalenderdatei und Team-Kalender, und alle müssen frei sein. Vor jedem weiteren
Kurstag geht eine Erinnerung raus.

**VKU ab 2027:** Die Verordnung verlangt vier Blöcke zu zwei Stunden an vier
verschiedenen Tagen und höchstens zwölf Personen. Das Formular lässt für
Kurse ab 1. Januar 2027 nichts anderes zu, und früher eingetragene VKU-Termine
in der alten Form werden online nicht mehr angeboten (die Seite
„Verfügbarkeit“ markiert sie). Bestehende Anmeldungen bleiben. Die Regel steht
in `src/lib/course-parts.ts` (`courseFormat`).

**Verfügbarkeit** wird je Angebot eingetragen, nicht nur je Person, weil
sich die Zeiten stark unterscheiden: der VKU findet praktisch immer abends
statt, Fahrstunden eher tagsüber. Eingetragen wird bei jedem Angebot ein
Datum mit Uhrzeit, auf Wunsch wiederholt: jeden Tag, jede Woche am selben
Wochentag oder jeden Monat am selben Wochentag an derselben Stelle (etwa
„jeden 4. Montag im Monat“; ab dem 5. Wochentag „jeden letzten“). Das
Enddatum ist freiwillig. Die Zusammenfassung unter dem Formular zeigt vor
dem Eintragen, was entsteht; die Liste zeigt je Serie die nächsten vier
Termine, einzelne Daten ab dem fünften aufklappbar.

Kurse (VKU, Nothilfekurs):
- Online buchbar bis ein Jahr voraus; die Buchungsseite zeigt die nächsten
  vier Kurstermine (`src/lib/course-horizon.ts`). Fahrstunden: 4 Wochen.
- Einzelne Termine einer Serie lassen sich im Kalender absagen oder
  verschieben wie ein einzelnes Datum. Der Termin wird dann in der Serie als
  ausgefallen vermerkt, die Serie läuft weiter.
- Ein eingetragener Kurstermin sperrt die Person für andere Angebote, auch
  solange sich noch niemand angemeldet hat.
- Ein Kurstermin mit Anmeldungen lässt sich unter Verfügbarkeit nicht
  entfernen, nur im Kalender über „Kurs absagen“ (mit Mail an alle). Wird
  eine Serie gelöscht, bleiben ihre Termine mit Anmeldungen als einzelne
  Daten stehen.

Abwesenheiten (Ferien, Arzttermin) gelten standardmässig für alle Angebote
einer Person und lassen sich auf ein einzelnes Angebot eingrenzen.

**In Dateien, danach neu bauen:**

| Was | Wo |
|---|---|
| Adresse, Telefon, Öffnungszeiten, Texte, Team, FAQ | `src/lib/site.ts` |
| Bilder | `public/images/` |
| Farben, Schrift, Abstände | `src/app/globals.css` |
| Rechtstexte | `src/app/impressum`, `datenschutz`, `agb` |

```bash
docker compose up -d --build
```

### Bilder ersetzen

Drei Platzhalter liegen unter `public/images/`. Ersetzen durch echte Fotos,
empfohlen 1600 × 1200 px, WebP oder JPEG, unter 300 KB. Weil diese Dateien
dauerhaft zwischengespeichert werden, beim Austausch einen **neuen Dateinamen**
vergeben und ihn in `src/lib/site.ts` eintragen — sonst sehen wiederkehrende
Besucher noch das alte Bild.

---

## Rechtliches

Impressum, Datenschutzerklärung und AGB sind **Vorlagen**. Sie beschreiben
zutreffend, was die Anwendung technisch tut, ersetzen aber keine
Rechtsberatung. Vor dem Aufschalten:

- Alle mit `###` markierten Angaben in `src/lib/site.ts` ersetzen.
- Absage- und Zahlungsfristen in den AGB mit der tatsächlichen Praxis abgleichen.
- Die Texte von einer rechtskundigen Person prüfen lassen.

Wird später etwas dazugebaut, das Daten an Dritte gibt — Zahlungsdienst,
Kartendienst, Statistik, Google-Kalender-Anbindung —, muss die
Datenschutzerklärung mitwachsen.

**Aufbewahrung.** Name, Mailadresse, Telefonnummer und Bemerkung werden zwei
Jahre nach dem Termin automatisch geleert (`src/lib/retention-period.ts`).
Die Frist steht fest im Code, weil sie auch in Datenschutzerklärung, AGB und
Buchungsformular steht; ein altes `RETENTION_DAYS` in der `.env` hat keine
Wirkung mehr. Buchungen aus der Zeit der 30-Tage-Frist behalten diese. Der
Termin selbst bleibt ohne Personenbezug bestehen, damit Auslastung und
Umsatz nachvollziehbar bleiben. Ausbildungskarten bleiben zwei Jahre ab der
letzten Lektion oder Prüfung (Art. 16 Fahrlehrerverordnung,
`CARD_RETENTION_MONTHS` in `src/lib/students.ts`) und werden dann ebenfalls
automatisch gelöscht. Wer keine Karte hat, dessen Lektionen lassen sich nach
dem Leeren niemandem mehr zuordnen. Bemerkungen zu Abwesenheiten im Team
verschwinden nach 30 Tagen. Buchhaltungsbelege unterliegen einer
zehnjährigen Aufbewahrungspflicht und gehören nicht in diese Anwendung.

---

## Sicherheit

| Angriff | Gegenmassnahme |
|---|---|
| SQL-Injection | Ausschliesslich gebundene Parameter über Drizzle; nirgends zusammengesetztes SQL |
| XSS | React maskiert jede Ausgabe, kein `dangerouslySetInnerHTML`; dazu CSP mit Einmalkennung pro Anfrage und `'strict-dynamic'` (mit Rückfall für alte Browser) |
| DOM-basiertes XSS | Trusted Types (`require-trusted-types-for 'script'`): Zeichenketten gelangen nicht mehr direkt in `innerHTML` & Co. Eine strenge Standard-Richtlinie (src/app/layout.tsx) lässt nur durch, was kein HTML-Element erzeugen kann, und Skripte nur von der eigenen Domain — nötig, weil React selbst an wenigen Stellen `innerHTML` setzt. Nur im Produktionsbetrieb aktiv, die Entwicklungsansicht von Next hält sich nicht daran. Bei Änderungen am Layout die Seitenwechsel Team ↔ Website im Produktionsbuild prüfen |
| Brute Force | 8 Fehlversuche je Adresse, danach Sperre mit wachsender Dauer; zusätzlich Zähler je Konto gegen verteilte Angriffe |
| Formularspam | Rechenaufgabe im Browser statt Bilderrätsel, dazu eine unsichtbare Formularfalle |
| Sitzungsdiebstahl | Cookie `HttpOnly`, `Secure`, `SameSite=Lax`; in der Datenbank liegt nur der Hash |
| CSRF | Next prüft bei jeder Server Action die Herkunft der Anfrage |
| Passwortdiebstahl | argon2id nach OWASP-Empfehlung; Passwörter sind nirgends lesbar |
| Überlastung durch Seitenaufrufe | Höchstens 600 Anfragen pro Minute und Anschluss (src/middleware.ts), darüber Antwort 429. Das ist grosszügig gewählt: der Browser lädt Menü-Links vor, eine Seitennavigation im Team-Bereich löst gut ein Dutzend Anfragen aus. Startseite und Buchung rechnen freie Termine aus und haben zusätzlich eine eigene Grenze von 180 pro Minute. Gezählt wird pro IPv4-Adresse bzw. pro IPv6-/64-Netz; ausgenommen sind nur Lebenszeichen, Cron und die internen Bildabrufe des Servers selbst. Nur im Produktionsbetrieb aktiv, zählt pro Serverprozess im Speicher |
| Übernommener Container | Dateisystem der Anwendung schreibgeschützt, keine Sonderrechte, getrennte Netze: der öffentliche Proxy erreicht weder Datenbank noch Mailversand, die Datenbank hat keinen Weg ins Internet (`docker-compose.yml`) |
| Speicher füllen mit grossen oder nie beendeten Anfragen | Caddy nimmt höchstens 64 KB an, mit Zeitlimit (`Caddyfile`) |
| Rechteausweitung | Jede Seite und jede Aktion prüft die Berechtigung serverseitig, nicht nur die Navigation |
| Bekannte Sicherheitslücken im Unterbau | Automatische Sicherheitsupdates für Betriebssystem und Docker-Basisabbilder, siehe [Serverpflege](#serverpflege-automatische-updates-und-aufräumlauf) |

Gesperrt wird immer der **Anschluss**: bei IPv4 die Adresse, bei IPv6 das
ganze /64-Netz (etwa `2001:db8:1:2::/64`) — ein Anschluss bekommt so ein Netz
und könnte sonst für jeden Versuch eine neue Adresse nehmen. Eine MAC-Adresse
steht dem Server nicht zur Verfügung — sie wird beim ersten Router ersetzt und
erreicht das Internet nie. Wer eine Sperre von Hand aufheben will:

```bash
docker compose exec db psql -U driveonpoint -c "delete from ip_blocks where ip = '203.0.113.42';"
```

### Wenn eine neue Seite dazukommt

Jede Seite unter `src/app` braucht `export const dynamic = "force-dynamic"`.
Die Inhaltsrichtlinie vergibt pro Anfrage eine neue Kennung für Skripte; eine
beim Bauen vorgerenderte Seite trüge eine veraltete, und der Browser würde
sämtliche Skripte blockieren. Im Layout allein wirkt die Zeile nicht.

---

## Entwicklung

```bash
npm install
cp .env.example .env          # DATABASE_URL auf die lokale Datenbank zeigen lassen
npm run db:setup
npm run dev
```

| Befehl | Zweck |
|---|---|
| `npm run dev` | Entwicklungsserver |
| `npm run build` | Produktionsbau |
| `npm run typecheck` | Typen prüfen |
| `npm run pruefen:buchung` | Buchungslogik gegen eine Entwicklungsdatenbank prüfen |
| `npm run pruefen:kurstage` | Rechnen mit Kursen über mehrere Tage prüfen |
| `npm run pruefen:simulation` | Viele gleichzeitige Buchungen, Absagen und Umbuchungen durchspielen |
| `npm run pruefen:team` | Suche, Zahlungen, Mails ans Team und Vertretungen prüfen |
| `npm run pruefen:karten` | Ausbildungskarten und Wochenblatt prüfen: Zuordnung, Zugriff, Minuten, Löschfristen |
| `npm run db:generate` | Migration aus dem Schema erzeugen |
| `npm run db:setup` | Migrationen einspielen, Angebote und erstes Konto anlegen |

### Sicherung

`deploy/backup.sh` läuft täglich um 03:27 (eingetragen von
`install-cron.sh`) und vor jedem wöchentlichen Update. Die Dateien liegen
unter `/var/backups/driveonpoint`, nur für root lesbar, und werden nach
30 Tagen gelöscht: sie enthalten auch Kundendaten, die inzwischen gelöscht
sind. Jede Datei wird nach dem Schreiben einmal ganz gelesen; schlägt etwas
fehl, kommt eine Mail an `ALERT_EMAIL`.

```bash
sudo deploy/backup.sh && sudo ls -lh /var/backups/driveonpoint
```

**Kopie ausser Haus.** Fällt der Server ganz aus, ist die Sicherung darauf
auch weg. Mit `rclone` und `gpg` geht jede Sicherung verschlüsselt in eine
Ablage deiner Wahl. Das Passwort zusätzlich woanders aufbewahren, ohne es ist
die Kopie wertlos:

```bash
sudo apt-get install -y rclone gpg && sudo rclone config
openssl rand -base64 32 | sudo tee /root/sicherung-passwort && sudo chmod 600 /root/sicherung-passwort
# in .env
SICHERUNG_RCLONE_ZIEL=ablage:driveonpoint
SICHERUNG_PASSWORTDATEI=/root/sicherung-passwort
```

**Zurückspielen.** Ersetzt alle Daten durch den Stand der Datei:

```bash
sudo touch /var/lib/driveonpoint-monitor/wartung
docker compose stop app
# nur bei einer Kopie von ausser Haus zuerst entschlüsseln:
#   sudo gpg --batch --pinentry-mode loopback --passphrase-file /root/sicherung-passwort -o DATEI.dump -d DATEI.dump.gpg
sudo cat /var/backups/driveonpoint/DATEI.dump \
  | docker compose exec -T db pg_restore -U driveonpoint -d driveonpoint --clean --if-exists --single-transaction
docker compose start app
sudo rm /var/lib/driveonpoint-monitor/wartung
```

Danach steht auch wieder in der Datenbank, was seit der Sicherung gelöscht
wurde; der nächste Aufräumlauf entfernt, was über der Frist liegt. Eine
Sicherung, die nie zurückgespielt wurde, ist keine Sicherung: einmal im Jahr
auf einem Testsystem ausprobieren.
