# CCode-Kit
[English (original)](README.md) · **Deutsch**

Nutze die kostenlosen CCode-Modelle über einen lokalen Proxy im Coding-Assistenten deiner Wahl.

Das Kit startet einen kleinen Proxy auf deinem Rechner. Dein Assistent spricht mit einem lokalen API-Key mit diesem Proxy, und der Proxy leitet jede Anfrage mit einem deiner eigenen CCode-API-Keys an CCode weiter. Du behältst deinen Assistenten und nutzt dein vorhandenes CCode-Kontingent. Der Proxy spricht OpenAI Chat Completions und Anthropic Messages. Clients für diese APIs brauchen eine Base-URL, den lokalen API-Key und eine Modell-ID.

## Schritt 1 — Prüfen, was du brauchst

- Einen oder mehrere eigene CCode-API-Keys.
- [Node.js 24 oder neuer](https://nodejs.org/). Prüfen mit `node --version`. Der Installer aus Schritt 2 prüft es ebenfalls.
- Einen Coding-Assistenten oder Client, der OpenAI Chat Completions (`POST /v1/chat/completions`) oder Anthropic Messages (`POST /v1/messages`) spricht.

Das Kit hat keine npm-Abhängigkeiten. Unter Linux wurden Proxy und Hintergrunddienst live geprüft; macOS- und Windows-Integration wurden mit simulierten Systembefehlen getestet, nicht auf den jeweiligen Systemen.

## Schritt 2 — Kit installieren

macOS und Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.ps1 | iex
```

Der Installer prüft Node.js 24 oder neuer und npm und installiert das Kit. In einem interaktiven Terminal startet er das Setup aus Schritt 3; andernfalls gibt er den Befehl für später aus. Ist der globale npm-Ordner für dich nicht beschreibbar, installiert der Installer für macOS und Linux nach `~/.local`, statt sudo zu verwenden. Steht `~/.local/bin` nicht in deinem `PATH`, gibt er die Zeile aus, die den Ordner hinzufügt. Die Skripte sind [install.sh](install.sh) und [install.ps1](install.ps1); lies sie vorher, wenn du magst.

Das Kit installiert zwei gleichwertige Befehle: `cckit` und den Alias `ccode-kit`.

<details>
<summary>Stattdessen mit npm oder aus einem Klon installieren</summary>

```sh
npm install -g github:ZepiGit/CCode-Kit
```

Oder aus einem Klon:

```sh
git clone https://github.com/ZepiGit/CCode-Kit.git
cd CCode-Kit
npm install -g .
```

`npm link` geht auch. Mit `npm test` im Klon läuft die Testsuite. Starte danach das Setup:

```sh
cckit setup
```

Die Installer lesen zwei Umgebungsvariablen. `CCKIT_REF` installiert einen anderen Branch, Tag oder Commit als `main`. `CCKIT_NO_SETUP=1` überspringt das Setup am Ende. Unter macOS und Linux setzt du die Variable vor `sh`. In PowerShell setzt du sie vor dem Befehl:

```sh
curl -fsSL https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.sh | CCKIT_NO_SETUP=1 sh
```

```powershell
$env:CCKIT_NO_SETUP = '1'; irm https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.ps1 | iex
```

</details>

## Schritt 3 — Setup ausführen

Der Installer startet das geführte Setup für dich. Um es später erneut auszuführen, zum Beispiel um einen Key hinzuzufügen, nimm:

```sh
cckit setup
```

Das Setup braucht ein interaktives Terminal. Bewege dich mit den Pfeiltasten (oder `k` und `j`), bestätige mit Enter oder wähle eine Option direkt mit 1–9. Bei Mehrfachauswahl schaltet die Leertaste einen Eintrag um. Strg-C bricht das Setup ab. `NO_COLOR=1` unterdrückt farbige Ausgabe. Es fragt nach drei Dingen, in dieser Reihenfolge:

1. **CCode-API-Keys.** Gib einen Key an der verdeckten Eingabe ein. Das Setup prüft ihn bei CCode und speichert ihn als `key-1`, `key-2` und so weiter. Lehnt CCode den Key mit einer HTTP-4xx-Antwort ab, speichert es ihn nicht. Bei Netzwerkfehlern, Zeitüberschreitungen, Rate-Limits (HTTP 408 und 429), Serverfehlern oder unbrauchbaren Antworten speichert es ihn mit einer Warnung. Eine leere Eingabe oder ein Key mit Leerzeichen oder Nicht-ASCII-Zeichen wird nicht gespeichert und führt zurück ins Menü. Nach jedem Key wählst du `Add another key` oder `Continue`. Sind schon Keys gespeichert, listet das Setup sie zuerst auf.
2. **Automatisch starten.** Wähle `Yes, start it automatically`, damit der Proxy bei jeder Anmeldung im Hintergrund läuft, oder `No thanks, I'll handle that myself.`, um ihn selbst zu starten. Kann das System den Proxy nicht automatisch starten, nennt das Setup den Grund und überspringt die Frage.
3. **Coding-Assistenten.** Das Setup sucht die Assistenten aus Schritt 5. Wähle `Add <assistant>`, um den Provider-Eintrag zu schreiben, oder `Finish setup`. Findet das Setup mehrere, bietet es `Add all N: …`, `Choose individually` und `Finish setup` an.

Die Zusammenfassung listet die Modelle, die CCode für deine Keys anbietet, die Verbindungsdaten und die wichtigsten Befehle (hier gekürzt):

```text
Setup complete.

Models (7)
  glm-5.3-free
  glm-5.4-free
  …

Connection
  Base URL   http://127.0.0.1:8467/v1
  Anthropic  http://127.0.0.1:8467
  API key    cckit_<your local proxy key>
  Proxy      running in the background, starts automatically

Commands
  cckit restart                    Restart the background proxy
  cckit stop                       Stop the background proxy
  cckit connection                 Show base URLs and API key again
  cckit models                     List the current models
  cckit limits                     Show plan, limits and resets for each key
  cckit keys add/remove <label>    Add or remove a CCode API key
  cckit autostart status           Background start: enable | disable | status
  cckit harness list               Coding assistants: list | add <id> | remove <id>
  cckit setup                      Run this setup again
```

Ohne Autostart lautet die Zeile `Proxy`: `not running — start it with: cckit start`, und die Befehlsliste beginnt mit `cckit start`. `cckit stop` und `cckit restart` bleiben immer in der Liste, steuern aber nur den Hintergrund-Proxy.

Das Setup behält deine Keys. Ist Autostart schon eingeschaltet, versucht es ohne weitere Frage einen Neustart mit den aktuellen Keys. Es aktualisiert vorhandene eigene Assistenten-Einträge und bietet neu erkannte Assistenten an; ein belegter neuer Port lässt den bisherigen Proxy unverändert und überspringt Assistenten-Änderungen.

### Von Hand einrichten

Auf einem Server oder in einem Skript ohne Terminal liest `--stdin` den Key aus einer Pipe. Wähle einen Namen und stelle deinen Key als `CCODE_API_KEY` bereit:

```sh
printf '%s\n' "$CCODE_API_KEY" | cckit keys add main --stdin
```

In einem Terminal kannst du stattdessen den verdeckten Prompt verwenden:

```sh
cckit keys add main
```

Für weitere Keys mit anderen Namen wiederholen. Anders als das Setup speichert `keys add` den Key ohne Prüfung bei CCode; Namen dürfen keine Leer- oder Steuerzeichen enthalten, und Keys bestehen aus druckbaren ASCII-Zeichen ohne Leerzeichen.

Starte den Proxy. Er läuft im Vordergrund, bis du Strg-C drückst:

```sh
cckit start
```

```text
CCode-Kit proxy is running.
Chat Completions base URL: http://127.0.0.1:8467/v1
Anthropic Messages base URL: http://127.0.0.1:8467
Run "cckit connection --port 8467" to print the base URLs and local API key.
The model catalog refreshes automatically; stored key changes need a restart.
```

In einem zweiten Terminal die Verbindungsdaten ausgeben:

```sh
cckit connection
```

```text
Chat Completions base URL: http://127.0.0.1:8467/v1
Local API key: cckit_<your local proxy key>
Anthropic Messages base URL: http://127.0.0.1:8467
```

Um den Proxy statt in einem Terminal bei der Anmeldung im Hintergrund zu starten, führe `cckit autostart enable` aus.

## Schritt 4 — Eine erste Anfrage senden

Der Proxy muss laufen, entweder im Hintergrund (Autostart) oder in einem Terminal, das du mit `cckit start` gestartet hast.

```sh
curl -sS http://127.0.0.1:8467/v1/chat/completions \
  -H "Authorization: Bearer cckit_<your local proxy key>" \
  -H "content-type: application/json" \
  -d '{"model":"glm-5.3-flash-free","messages":[{"role":"user","content":"Reply with ok"}]}'
```

Enthält die JSON-Antwort `ok`, arbeiten Key, Proxy und CCode zusammen. `GET /v1/models` listet die Modelle, die du nutzen kannst.

## Schritt 5 — Im Assistenten verwenden

Das Setup kann den Provider-Eintrag für OpenCode, OMP, pi, Continue und Goose schreiben. Um einen Eintrag später hinzuzufügen, zu aktualisieren oder zu entfernen, nimm die `cckit harness`-Befehle mit der ID des Assistenten (`opencode`, `omp`, `pi`, `continue` oder `goose`):

```sh
cckit harness list              # unterstützte Assistenten: erkannt, hinzugefügt
cckit harness add opencode      # Eintrag hinzufügen oder aktualisieren
cckit harness remove opencode   # Eintrag wieder entfernen
```

Ein Eintrag registriert den Proxy als OpenAI-kompatiblen Provider in der eigenen Konfigurationsdatei des Assistenten. OpenCode, OMP, pi und Goose bekommen einen Provider mit der ID `ccode-kit`. Continue kennt keine eigenen Provider-IDs; dort fügt das Kit pro Modell einen Modell-Eintrag in `~/.continue/config.yaml` ein, benannt `<model id> (CCode-Kit)` mit `provider: openai`, hinter deinen eigenen Modellen.

Ein Eintrag enthält die Base-URL, den lokalen Key im Klartext und die Modelle, die CCode in diesem Moment angeboten hat. Die Modellliste aktualisiert sich nicht selbst: Führe `cckit harness add <id>` oder `cckit setup` erneut aus, um sie zu erneuern. Das Kit überschreibt seinen eigenen Eintrag bei jeder Erneuerung, also nimm eigene Änderungen außerhalb davon vor. Die Pfade in der folgenden Tabelle gelten auch für `cckit harness remove`; verwende dabei dieselben Umgebungsvariablen wie beim Hinzufügen.

<details>
<summary>Modelldaten und Konfigurationsdateien der Assistenten</summary>

Der Eintrag begrenzt die maximale Ausgabe auf 32000 Tokens oder das kleinere Modelllimit. Das hält CCodes Credit-Reservierung bei Streams klein; das Kontextfenster bleibt unverändert. Aktualisiere auch ältere Einträge einmal mit `cckit harness add <id>` oder `cckit setup`, damit sie diese Begrenzung erhalten.

| Assistent | Namen und Reasoning-Einstellungen |
| --- | --- |
| OpenCode | Anzeigename aus CCodes Katalog, sonst Modell-ID; Varianten für die angebotenen Effort-Stufen. OpenCode 2 ignoriert das alte Reasoning-Flag und kann bei Modellen ohne Reasoning-Steuerung im Katalog eigene Standardstufen anbieten. |
| OMP (Oh My Pi) | Anzeigename, Reasoning ja/nein und unterstützte angebotene Effort-Stufen. Der OpenAI-kompatible Transport kann Reasoning nicht ausschalten. |
| pi | Anzeigename, Reasoning ja/nein und Zuordnung der angebotenen Thinking-Stufen; `off` wird nur freigegeben, wenn CCode den Modus `none` nennt. |
| Goose | Modell-ID und Reasoning ja/nein, kein Effort-Wähler und kein eigener Modell-Anzeigename. |
| Continue | `<model id> (CCode-Kit)` als Eintragsname; keine Reasoning-Metadaten. |

Fehlen Reasoning-Angaben im Katalog, schreibt das Kit dazu nichts; ein ausdrückliches `null` wird bei den unterstützenden Assistenten zu `reasoning: false`. Die Einstellungen sind eine Momentaufnahme, keine laufende Synchronisierung.

`~` bezeichnet dein Home-Verzeichnis, unter Windows `%USERPROFILE%`:

| Assistent | Standarddatei | Abweichender Pfad |
| --- | --- | --- |
| OpenCode | `~/.config/opencode/opencode.json`; vorhandenes `opencode.jsonc` hat Vorrang | `OPENCODE_CONFIG` setzt die Datei, sonst `OPENCODE_CONFIG_DIR` den Ordner, sonst `XDG_CONFIG_HOME/opencode`. |
| OMP | `~/.omp/agent/models.yml`; vorhandenes `models.yaml` wird genutzt, wenn `models.yml` fehlt | `PI_CODING_AGENT_DIR` setzt den Agent-Ordner. |
| pi | `~/.pi/agent/models.json` | `PI_CODING_AGENT_DIR` setzt den Agent-Ordner. |
| Continue | `~/.continue/config.yaml` | `CONTINUE_GLOBAL_DIR` setzt den Ordner. |
| Goose | macOS/Linux: `~/.config/goose/custom_providers/ccode-kit.json`; Windows: `%APPDATA%\Block\goose\config\custom_providers\ccode-kit.json` | Absolutes `GOOSE_PATH_ROOT` setzt den Stammordner mit `config/custom_providers` darunter; sonst setzt unter macOS/Linux ein absolutes `XDG_CONFIG_HOME` den Konfigurationsstamm. Ohne `APPDATA` gilt unter Windows `~/AppData/Roaming`. |

OMP und pi verwenden dieselbe Override-Variable; setze sie passend zum Assistenten, den du gerade einrichtest. Solange beide auf denselben Ordner zeigen, gilt im Setup und bei `cckit harness list` nur der Assistent als erkannt, dessen eigene Datei dort liegt (`models.yml` für OMP, `models.json` für pi); `cckit harness add <id>` funktioniert weiterhin für beide. Gibt es bei OMP nur eine alte `models.json`, starte OMP einmal für die Migration. Continue verlangt die Migration einer vorhandenen `config.json` nach YAML, bevor das Kit eine neue `config.yaml` anlegt.

</details>

Bevor das Kit eine bestehende Datei mit eigenen Einstellungen von dir ändert, sichert es das Original daneben als `<file>.cckit-backup` und gibt den Pfad aus. Dateien, die ausschließlich den Kit-Eintrag enthalten, brauchen keine Sicherung. Das Kit ändert nur seinen eigenen Eintrag und lehnt Dateien, die es nicht sicher bearbeiten kann, mit einer Begründung ab. Enthält die Datei schon einen Eintrag mit derselben ID, den das Kit nicht geschrieben hat (bei Continue ein Modell, dessen Name auf `(CCode-Kit)` endet), bricht das Kit mit einer Fehlermeldung ab und lässt die Datei unverändert. `cckit harness remove` stellt die Datei exakt so wieder her, wie sie war, wenn sich seitdem nichts anderes in ihr geändert hat (eine Datei, die das Kit angelegt hat, wird gelöscht); andernfalls entfernt es nur den Eintrag des Kits.

Goose legt seinen Eintrag in einer eigenen Datei ab, `custom_providers/ccode-kit.json` im Konfigurationsordner von Goose (standardmäßig `~/.config/goose` unter macOS und Linux). Entfernt ein anderer Editor den Eigentumsmarker des Kits, erkennt das Kit die Datei nicht mehr als seine eigene. Benenne die Datei um oder verschiebe sie und führe `cckit harness add goose` erneut aus, wenn du den Kit-Eintrag wiederherstellen möchtest.

Jeder andere Client mit einem eigenen OpenAI-Chat-Completions-Provider braucht drei Werte, die du von Hand einträgst:

| Einstellung | Wert |
| --- | --- |
| Base-URL | `http://127.0.0.1:8467/v1` |
| API-Key | der lokale Key aus `cckit connection` |
| Modell | eine der IDs aus `GET /v1/models` |

Am 30.11.2026 bot CCode diese sieben kostenlosen Modelle an: `glm-5.3-free`, `glm-5.4-free`, `glm-5.3-flash-free`, `kimi-k3.1-pro-free`, `deepseek-v4.1-flash-free`, `qwen-4-max-free` und `qwen-3.8-max-free`. `qwen-4-max-free` stand im Katalog, war an diesem Tag aber vorübergehend abgeschaltet (`model_unavailable`). Ein Katalogeintrag garantiert keine erfolgreiche Antwort. Der Proxy aktualisiert seinen Katalog automatisch.

### Anthropic-Clients und Claude Code

Anthropic-Clients brauchen diese drei Werte von Hand; die Base-URL enthält kein `/v1`, weil der Client `/v1/messages` anhängt:

| Einstellung | Wert |
| --- | --- |
| Base-URL | `http://127.0.0.1:8467` |
| API-Key oder Auth-Token | der lokale Key aus `cckit connection` |
| Modell | eine der IDs aus `GET /v1/models` |

Claude Code zum Beispiel für eine einzelne Sitzung in einer POSIX-Shell starten:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8467 \
ANTHROPIC_AUTH_TOKEN='cckit_<your local proxy key>' \
ANTHROPIC_MODEL=glm-5.3-flash-free \
ANTHROPIC_DEFAULT_HAIKU_MODEL=glm-5.3-flash-free \
ANTHROPIC_DEFAULT_SONNET_MODEL=glm-5.3-flash-free \
ANTHROPIC_DEFAULT_OPUS_MODEL=glm-5.3-flash-free \
claude
```

`ANTHROPIC_DEFAULT_HAIKU_MODEL` wählt auch das kleine Modell für Hintergrundaufrufe ([Claude-Code-Referenz](https://code.claude.com/docs/en/env-vars)). `ANTHROPIC_DEFAULT_SONNET_MODEL` und `ANTHROPIC_DEFAULT_OPUS_MODEL` ordnen auch diese Aliase einem freien Modell zu, damit Subagenten oder `/model` keine unbekannten `claude-*`-IDs senden. Claude Code zeigt einen harmlosen Hinweis, dass es das Modell nicht erkennt und ein Kontextfenster von 1 Million Tokens annimmt; das tatsächliche Fenster jedes Modells steht als `context_window` in `GET /v1/models`. Das ist eine manuelle Einrichtung: `cckit harness` hat keinen Claude-Code-Eintrag. Die Kompatibilität hängt von Client und Modell ab.

Sende auch auf der Messages-Route `max_tokens`: Ohne Begrenzung reserviert eine Streaming-Anfrage das ganze 5-Stunden-Fenster, bis sie endet. `count_tokens` liefert CCodes Schätzung, keine garantierte exakte Tokenzahl. Fehler auf der Anthropic-Route haben Anthropics Fehlerformat. Die OpenAI-Responses-API wird weiterhin nicht angeboten.

## Der Proxy

Endpunkte: `GET /v1/models`, `GET /v1/models/<id>`, `POST /v1/chat/completions`, `POST /v1/messages` und `POST /v1/messages/count_tokens`. Alle akzeptieren den lokalen Key als `Authorization: Bearer` oder `x-api-key`.

```sh
cckit setup                  # geführtes Setup: Keys, Autostart, Assistenten
cckit start                  # im Vordergrund auf 127.0.0.1:8467 starten
cckit start --port 9000      # auf einem anderen Port starten
cckit connection             # Base-URLs und lokalen Key ausgeben
cckit models                 # Modelle auflisten, die CCode für deine Keys anbietet
cckit limits                 # Tarif, Limits und Reset-Zeiten pro Key anzeigen
cckit keys list              # Key-Namen auflisten, nie die Keys
cckit keys add <label>       # einen Key unter einem Namen speichern
cckit keys remove <label>    # einen Key entfernen
cckit autostart enable       # bei der Anmeldung im Hintergrund starten
cckit autostart disable      # stoppen und den Autostart-Eintrag entfernen
cckit autostart status       # zeigen, ob er aktiv ist und läuft
cckit restart                # den Hintergrund-Proxy starten oder neu starten
cckit stop                   # den Hintergrund-Proxy stoppen; Autostart bleibt an
cckit harness list           # unterstützte Assistenten auflisten
cckit harness add <id>       # Eintrag eines Assistenten hinzufügen oder aktualisieren
cckit harness remove <id>    # Eintrag wieder entfernen
```

Mit `cckit limits` fragst du Tarif, Key-Ablauf, Ratenlimits und Credit-Fenster direkt bei CCode ab, auch wenn der Proxy nicht läuft. Beispiel mit einem gespeicherten Key namens `main`:

```sh
cckit limits
```

```text
main
  Plan      free · key expires 2026-12-30 14:08 UTC
  Rate      30 requests/minute · 4 at the same time
  5 hours   0 of 2 credits used · not started
  Week      0.21 of 5 credits used · resets in 6 d 21 h 26 min
  Month     0.21 of 10 credits used · resets in 29 d 21 h 26 min
```

Werte kommen von CCode, nicht vom Proxy; fehlende Felder bleiben weg. Ein Reset steht als verbleibende Zeit da (`resets in 3 h 12 min`, bei längeren Fenstern mit Tagen, oder `resets now`, sobald der Zeitpunkt erreicht ist), der Key-Ablauf als UTC-Datum. `not started` bedeutet ein noch nicht begonnenes Fenster. `used up`, `expired` und `expires in 1 day` / `expires in N days` markieren aufgebrauchte Fenster, abgelaufene Keys und Keys mit höchstens sieben Tagen Restlaufzeit. Fehler stehen unter dem Key-Namen, nie unter dem geheimen Key; Teilantworten bleiben sichtbar. Der Exit-Code ist 0, wenn mindestens einer der beiden Endpunkte für einen Key eine brauchbare erfolgreiche Antwort liefert, sonst 1.

Bei Messungen zeigten zwei Keys desselben CCode-Kontos identische Zeitfenster: Ein zweiter Key dieses Kontos fügt kein Kontingent hinzu. Abschnitt 3 von CCodes [Acceptable Use Policy](https://ccode.si/acceptable-use) verbietet, mehrere Konten oder GitHub-Konten für mehr kostenlose Credits oder zum Umgehen von Limits anzulegen sowie Keys oder Konten zu teilen, zu verkaufen oder zu vermieten.

Key-Änderungen gelten nach einem Neustart des Proxys: Führe `cckit restart` für den Hintergrund-Proxy aus. `cckit setup`, `cckit autostart enable` und `cckit harness add` akzeptieren ebenfalls `--port`; der Autostart-Eintrag und die Assistenten-Einträge speichern den Port, den du angibst. Ohne `--port` verwenden diese Befehle und `cckit connection` den für den Hintergrund-Proxy gespeicherten Port, oder 8467, wenn es keinen gibt. So bleibt ein eigener Port bei einem Update und einem späteren `cckit setup` erhalten. Auch `cckit restart` verwendet den gespeicherten Hintergrund-Port. Ein mit `cckit start --port <port>` im Terminal gestarteter Proxy speichert nichts: Gib den anderen Befehlen dort dasselbe `--port` mit.

<details>
<summary>Autostart unter Linux, macOS und Windows</summary>

Autostart startet den Proxy bei deiner Anmeldung im Hintergrund, ohne Fenster. Beendet sich der Proxy mit einem Fehler, zum Beispiel weil das Netzwerk bei der Anmeldung noch nicht bereit ist, startet das System ihn nach 30 Sekunden erneut, so oft wie nötig. Er erholt sich also von selbst, sobald das Netzwerk da ist.

Manche Fehler verschwinden nicht, bevor du etwas änderst: Es ist kein Key gespeichert, CCode hat alle gespeicherten Keys abgelehnt, oder der Port ist schon belegt. In diesen Fällen endet `cckit start` mit dem Exit-Code 78, und das System startet den Proxy nicht erneut, damit ein abgelehnter Key nicht weiter Anfragen an CCode schickt. Nachdem du die Ursache behoben hast, führe `cckit restart` aus. Jedes System nutzt seinen eigenen Mechanismus:

- **Linux:** ein systemd-Benutzerdienst namens `ccode-kit.service`. Seine Ausgabe geht ins Journal: `journalctl --user -u ccode-kit`. Der Dienst startet bei der Anmeldung.
- **macOS:** ein LaunchAgent namens `io.github.zepigit.ccode-kit`. Seine Ausgabe geht nach `~/Library/Logs/ccode-kit/proxy.log`. Ein Log über 1 MiB wird beim nächsten Start des Proxys neu begonnen.
- **Windows:** eine geplante Aufgabe namens `CCode-Kit Proxy`, die bei der Anmeldung ohne Administratorrechte einen versteckten JScript-Launcher über `wscript.exe` startet. Der Launcher führt Node aus und steuert Wiederholungen. Die Ausgabe geht in `proxy.log` im Konfigurationsordner des Kits, standardmäßig `%USERPROFILE%\.config\ccode-kit` (oder unter `XDG_CONFIG_HOME`). Ein Log über 1 MiB wird beim nächsten Start des Proxys neu begonnen.

Der Hintergrund-Proxy verwendet das bei `autostart enable` gesetzte `XDG_CONFIG_HOME` oder das Standardverzeichnis. Nutze für spätere `cckit`-Befehle denselben Wert. Nachdem du einen Key hinzugefügt oder entfernt hast, führe `cckit restart` aus. `cckit stop` stoppt nur den Hintergrund-Proxy und lässt Autostart eingeschaltet: Bei der nächsten Anmeldung oder beim nächsten Neustart startet er wieder, oder sofort mit `cckit restart`. Die Aliase `cckit autostart stop` und `cckit autostart restart` funktionieren ebenfalls. Ein mit `cckit start` in einem Terminal gestarteter Proxy wird dort mit Strg-C beendet; die Hintergrundbefehle steuern ihn nicht. `cckit autostart disable` stoppt den Hintergrund-Proxy und entfernt, was `cckit autostart enable` geschrieben hat.

</details>

<details>
<summary>Modellkatalog, Key-Rotation und Fehler</summary>

**Modellkatalog.** Beim Start fragt der Proxy mit jedem gespeicherten Key den Modellkatalog von CCode ab und behält die Modelle, deren ID auf `-free` endet. Jedes Modell wird mit CCodes eigenen Metadaten ausgeliefert, unverändert: Kontextfenster, maximale Ausgabe, Preise und Fähigkeiten. Die Modellliste aktualisiert sich automatisch: bei Anfragen nach unbekannten Modellen höchstens einmal pro Minute (die Anfrage wartet darauf) und beim Abrufen einer über eine Stunde alten Liste im Hintergrund. Solange ein gespeicherter Key noch keinen Katalog hat, stoßen auch Anfragen nach bekannten Modellen (Chat Completions, Messages und Tokenzählung) eine Aktualisierung im Hintergrund an, höchstens einmal pro Minute, sofern CCode den Key nicht abgelehnt hat. Abgelehnte Keys werden nur bei den anderen Aktualisierungsauslösern erneut abgefragt. Erfolgreich abgefragte Keys erhalten den neuen Katalog; für nicht erreichbare Keys bleibt der bisherige erhalten, und Keys, die CCode ablehnt, verlieren ihren. So erscheinen neue Modelle und nicht mehr angebotene verschwinden. Änderungen an gespeicherten Keys brauchen weiterhin einen Neustart. Die mit `cckit harness add` geschriebenen Modelllisten der Assistenten bleiben Momentaufnahmen. Ein Modell wird nur über einen Key geschickt, in dessen Katalog es stand. Kann kein Key den Katalog lesen, startet der Proxy nicht und nennt den Grund.

**Key-Rotation.** Jede Anfrage nutzt den ersten gespeicherten Key ohne Cooldown. Einen Key, den CCode mit HTTP 401 ablehnt, zum Beispiel einen abgelaufenen, überspringt der Proxy: Die Anfrage geht an den nächsten Key, und die nächste Katalog-Aktualisierung nimmt den abgelehnten Key heraus, bis er wieder funktioniert. Eine erfolgreiche Antwort setzt einen Key nie auf Cooldown. Bei einem 429 ohne Fehlercode (jeder 429 auf der Anthropic-Route, ein solcher 429 bei Chat Completions) fragt der Proxy CCodes Limits für den Key ab; gleichzeitige Prüfungen teilen einen Aufruf und die Antwort bleibt fünf Sekunden gültig. Ein aufgebrauchtes Fenster führt zu Cooldown und zum nächsten Key, andernfalls, auch bei einer fehlgeschlagenen Limits-Abfrage, wird die Fehlerantwort mit numerischem `Retry-After` weitergegeben. Nach einem Nutzungslimit-Fehler bekommt der Key einen Cooldown bis zu der Reset-Zeit, die CCode in den `x-ccode-limit-*`-Headern, `GET /v1/limits` oder `Retry-After` nennt, und die Anfrage geht an den nächsten Key. Braucht eine Anfrage einen Key mit Cooldown, prüft der Proxy ihn einmal pro Minute bei CCode erneut und beendet den Cooldown, wenn Credits verfügbar sind: CCode zählt die größtmögliche Antwort einer laufenden Streaming-Anfrage bis zu deren Ende als verbraucht. Sende `max_tokens` (die mit `cckit harness add` geschriebenen Assistenten-Einträge tun das, auf 32000 Ausgabe-Tokens begrenzt); sonst reserviert eine Streaming-Anfrage das ganze 5-Stunden-Fenster und parallele Anfragen auf diesem Key werden bis zu ihrem Ende abgelehnt. Ist kein für das Modell zugelassener Key nutzbar, antwortet der Proxy mit HTTP 429: `insufficient_quota` bei Chat Completions, `rate_limit_error` bei Messages. Haben alle diese Keys Cooldown, nennt `Retry-After` den nächsten Reset oder Prüfzeitpunkt (höchstens eine Minute); die Meldung nennt den frühesten bekannten Reset. Ohne bekannten Reset kann `Retry-After` fehlen. Cooldowns liegen nur im Speicher und enden, wenn der Proxy stoppt.

**Fehler.** Die Anthropic-Routen antworten mit `{"type":"error","error":{"type":"…","message":"…"}}`, ohne `code`; ein 403 kann ein vorübergehend nicht verfügbares Modell oder fehlenden Tarifzugriff bedeuten. Andere Fehler auf der Chat-Completions-Route behalten ihren HTTP-Status und erkannte Fehlercodes, zum Beispiel `rate_limit_exceeded` oder `concurrency_limit_exceeded`. `model_unavailable` bedeutet, dass CCode das Modell vorübergehend abgeschaltet hat: ein anderes Modell verwenden. Dabei gibt es weder Key-Rotation noch Cooldown. Der Proxy schreibt eine eigene Fehlermeldung. Für jede Anfrage, die bei CCode oder im Proxy scheitert, schreibt er außerdem eine Zeile in seine Ausgabe (das Terminal oder das unter Autostart genannte Hintergrund-Log): Zeit, Route, HTTP-Status sowie CCodes eigener Fehlercode und Meldung, nie ein gespeicherter Key oder der lokale Key. Bei Fehlern wird von CCodes Headern nur ein numerischer `Retry-After` weitergegeben. Erfolgreiche Antworten behalten ihren Content-Type, nicht CCodes Rate-Limit-Header.

**Streaming und Grenzen.** Erfolgreiche gestreamte (`"stream": true`) und normale Antworten werden unverändert durchgereicht; Fehler erhalten die oben beschriebenen eigenen Meldungen. Request-Bodys sind auf 16 MiB begrenzt. Trennt dein Client die Verbindung, wird die Anfrage an CCode abgebrochen.

</details>

## Hilfe

- **`No CCode API keys stored`:** `cckit setup` ausführen oder einen Key mit `cckit keys add <name>` hinzufügen.
- **`cckit setup needs an interactive terminal`:** in einem Terminalfenster ausführen. Ohne Terminal die Schritte selbst ausführen: `cckit keys add <name> --stdin`, `cckit autostart enable` und `cckit harness add <id>`.
- **`model discovery failed for all N key(s)`:** die Keys prüfen. Die Meldung nennt HTTP-Status und Fehlercode jedes Fehlschlags, nie den Key.
- **`model_not_found` (Chat Completions) oder `not_found_error` (Messages) vom Proxy:** die Modell-ID steht nicht im aktuellen Katalog. Der Proxy versucht bei unbekannten Modellen höchstens einmal pro Minute eine Aktualisierung und erneuert eine über eine Stunde alte Liste beim Abruf im Hintergrund. `GET /v1/models` prüfen und bei gerade hinzugefügten Modellen nach einer Minute erneut versuchen. Mit `cckit harness add <id>` die Momentaufnahme eines Assistenten erneuern; nur Änderungen an gespeicherten Keys brauchen einen Proxy-Neustart.
- **HTTP 429 `insufficient_quota` (Chat Completions) oder `rate_limit_error` mit „No upstream key is currently usable“ (Messages):** kein für das Modell zugelassener Key ist nutzbar. Einen vorhandenen `Retry-After` abwarten (bei Cooldown höchstens eine Minute); `cckit limits` zeigt, ob das Zeitfenster wirklich aufgebraucht ist. Während eine Anfrage streamt, kann auch dort das 5-Stunden-Fenster als aufgebraucht erscheinen, weil CCode die größtmögliche Antwort bis zum Stream-Ende reserviert.
- **HTTP 401 `invalid_api_key` (Chat Completions) oder `authentication_error` mit „Invalid API key“ (Messages) vom Proxy:** dein Client schickt den falschen lokalen Key. Erneut aus `cckit connection` kopieren.
- **HTTP 401 `upstream_invalid_api_key` (Chat Completions) oder `authentication_error` mit einer Upstream-HTTP-Meldung (Messages):** CCode hat jeden gespeicherten Key abgelehnt, der das Modell anbietet; ein einzelner abgelehnter Key wird übersprungen, solange ein anderer funktioniert. Den abgelehnten Key entfernen und den aktuellen hinzufügen, danach `cckit restart` ausführen, falls der Proxy im Hintergrund läuft. `cckit limits` zeigt, welchen Key CCode ablehnt.
- **HTTP 403 `model_unavailable` bei Chat Completions:** CCode hat das Modell vorübergehend abgeschaltet. Ein anderes Modell wählen; ein Key-Wechsel hilft dabei nicht.
- **HTTP 429 `rate_limit_exceeded` oder `concurrency_limit_exceeded` bei Chat Completions:** Anfragen verlangsamen oder weniger gleichzeitig senden; einen numerischen `Retry-After` abwarten. Bei Messages heißt beides `rate_limit_error`; verfügbare Credits in `cckit limits` sprechen gegen ein aufgebrauchtes Fenster.
- **HTTP 403 `permission_error` bei Messages:** CCode hat die Anfrage abgelehnt. Ein anderes Modell versuchen oder den Tarif prüfen; die Antwort unterscheidet diese Ursachen nicht.
- **`Port N is already in use by another program`:** das Programm auf diesem Port beenden, meist einen mit `cckit start` gestarteten Proxy (Strg-C in dessen Terminal), und erneut versuchen. Vor dem Hintergrundstart prüft das Kit den Port durch kurzes Binden. Auf demselben Port stoppt es zuerst seinen Dienst; bei einem Portwechsel prüft es vor dem Stoppen, sodass ein belegter neuer Port den bisherigen Proxy unverändert lässt. Das Setup überspringt dann Assistenten-Änderungen und zeigt die bisherigen Verbindungs-URLs. Bei einem Konflikt auf demselben Port bleibt vorhandener Autostart eingeschaltet, der Hintergrund-Proxy aber gestoppt. Nach dem Freigeben des Ports `cckit restart` ausführen. Beim erstmaligen Einschalten wird bei einem Konflikt nichts geschrieben oder registriert.
- **`Port N could not be used: <system error>`:** einen anderen Port wählen oder den genannten Berechtigungs- oder Systemfehler beheben, dann erneut versuchen. Bei einem fehlgeschlagenen Portwechsel bleibt der bisherige Proxy unverändert.
- **`There is no background proxy because autostart is off`:** `cckit stop` und `cckit restart` steuern nur den Hintergrund-Proxy. Mit `cckit autostart enable` einschalten; einen mit `cckit start` gestarteten Proxy mit Strg-C in dessen Terminal beenden.
- **`Autostart is on, but the proxy is not running.`:** mit `cckit restart` starten; bleibt er aus, den angezeigten Log-Hinweis prüfen.
- **`Autostart is not available here`:** die Meldung nennt den Grund. Unter Linux braucht Autostart eine systemd-Benutzersitzung. Container und WSL ohne systemd haben keine; unter WSL zuerst eine systemd-Benutzersitzung einrichten. Unter macOS braucht Autostart eine Desktop-Anmeldesitzung, also das Setup im Terminal am Mac selbst ausführen, nicht über SSH. Unter Windows braucht es `schtasks.exe` und `wscript.exe`. Bis Autostart funktioniert, den Proxy selbst mit `cckit start` starten.
- **`cckit` wird nach der Installation nicht gefunden:** der Ordner mit dem Befehl steht nicht in deinem `PATH`. Der Installer gibt die Zeile aus, die ihn hinzufügt. Nach dem Hinzufügen ein neues Terminal öffnen.
- **`running scripts is disabled on this system` in Windows PowerShell:** Deine PowerShell-Richtlinie lässt die `.ps1`-Wrapper nicht zu. Stattdessen `cckit.cmd` und `npm.cmd` eingeben (zum Beispiel `cckit.cmd setup`), die Befehle in der Eingabeaufforderung ausführen. Das Kit ändert die Richtlinie nicht selbst.
- **`Install Node.js 24 or newer (npm comes with it)` im Installer:** die aktuelle Version von [nodejs.org](https://nodejs.org/) installieren, ein neues Terminal öffnen und den Installer erneut ausführen.
- **`npm could not install CCode-Kit` im Installer:** Netzwerk und gegebenenfalls `CCKIT_REF` prüfen; npm muss den genannten Branch, Tag oder Commit herunterladen können.
- **`Setup did not finish; run "cckit setup" again.`:** Installation und gespeicherte Keys bleiben erhalten; den gemeldeten Fehler beheben und `cckit setup` erneut ausführen.
- **`Not changing` bei einem Assistenten:** den genannten Dateikonflikt beheben; das Kit rät bei fremden Einträgen oder unsicherer Syntax nicht.
- **`Another cckit process holds the state lock`:** ein anderer `cckit`-Befehl schreibt gerade den Zustand, oder ein abgebrochener Prozess hat die Sperre hinterlassen. Nur wenn kein `cckit`-Prozess mehr läuft, die genannte Lock-Datei löschen.

## Vor der Nutzung

- **Der Proxy gibt sich als CCode-App aus.** CCode liefert die kostenlosen Modelle nur an Anfragen aus der eigenen App, die auf der Bun-Laufzeit läuft. Deshalb sendet der Proxy Buns User-Agent. Er nutzt dieselben Endpunkte und dasselbe Anfrageformat wie die App und rührt die Nutzungslimits nicht an: CCode setzt sie durch; Keys desselben Kontos teilen ein Kontingent, ein zweiter Key erhöht es nicht. CCode behandelt API-Nutzung aus anderen Tools als Funktion bezahlter Tarife (Fehlercode `plan_required`), und Abschnitt 3 der [Acceptable Use Policy](https://ccode.si/acceptable-use) verbietet, Tarifgrenzen zu umgehen, mehrere Konten oder GitHub-Konten für mehr kostenlose Credits anzulegen sowie Keys oder Konten zu teilen, zu verkaufen oder zu vermieten. Abschnitt 5 nennt Key-Sperrung und Kontoschließung als mögliche Folgen. Free-Plan-Keys über diesen Proxy zu nutzen, ist deine Entscheidung und dein Risiko.
- **Keys liegen im Klartext** in `~/.config/ccode-kit/state.json` (oder `$XDG_CONFIG_HOME/ccode-kit/state.json`). Unter macOS/Linux setzt das Kit den Ordner auf Modus 700 und die Datei auf 600. Unter Windows heißt der Ordner `%USERPROFILE%\.config\ccode-kit`, das Kit setzt dort keine eigenen Windows-Zugriffslisten. Prüfe, wer auf den Ordner zugreifen kann. Der lokale Proxy-Key steht in derselben Datei. Gib ihn nie weiter.
- **Der lokale Proxy-Key steht außerdem im Klartext** in der Konfigurationsdatei jedes Assistenten, den du hinzufügst (Schritt 5). Behandle diese Dateien wie `state.json`.
- **Der Proxy lauscht nur auf 127.0.0.1** und lehnt jede Anfrage ohne den lokalen Key ab. Er liest nicht die gespeicherten Zugangsdaten der CCode-App. Einen Hintergrunddienst installiert er oder die Konfiguration eines Assistenten ändert er nur, wenn du das in `cckit setup` wählst oder selbst `cckit autostart enable` oder `cckit harness add` ausführst.

## Kit aktualisieren oder entfernen

**Aktualisieren:** Mit `cckit stop` den Hintergrund-Proxy stoppen oder Strg-C im Terminal eines Vordergrund-Proxys drücken. Dann den Installationsbefehl aus Schritt 2 erneut ausführen. Deine Keys und der lokale Proxy-Key bleiben erhalten. Der Installer startet das Setup erneut: Wähle bei der Key-Abfrage `Continue`. Das Setup startet den Hintergrund-Proxy neu und aktualisiert die Assistenten-Einträge, die das Kit früher geschrieben hat. Hast du mit npm installiert, führe stattdessen `npm install -g github:ZepiGit/CCode-Kit` und danach `cckit setup` aus.

**Entfernen:** Einen Vordergrund-Proxy zuerst mit Strg-C beenden. Mache dann rückgängig, was das Setup hinzugefügt hat, solange die Befehle noch installiert sind. Wiederhole `cckit harness remove` für jeden Assistenten, den du hinzugefügt hast.

macOS und Linux:

```sh
cckit autostart disable
cckit harness remove opencode
npm uninstall -g ccode-kit
rm -r "${XDG_CONFIG_HOME:-$HOME/.config}/ccode-kit"
```

Windows PowerShell, mit den `.cmd`-Befehlen, damit sie unter der Standard-Ausführungsrichtlinie funktionieren:

```powershell
cckit.cmd autostart disable
cckit.cmd harness remove opencode
npm.cmd uninstall -g ccode-kit
Remove-Item -Recurse "$env:USERPROFILE\.config\ccode-kit"
```

Der letzte Befehl jedes Blocks löscht deine gespeicherten Keys und den lokalen Proxy-Key. Unter Windows heißt der Ordner `%USERPROFILE%\.config\ccode-kit`, außer du hast `XDG_CONFIG_HOME` gesetzt; dann lösche stattdessen `ccode-kit` in diesem Ordner.

Bei einer Aktualisierung nach `~/.local` nutze `npm install -g --prefix ~/.local github:ZepiGit/CCode-Kit`; `npm link` lässt sich mit `npm unlink -g ccode-kit` entfernen. Hat der Installer das Kit nach `~/.local` gelegt, führe statt des einfachen `npm uninstall` den Befehl `npm uninstall -g --prefix ~/.local ccode-kit` aus. Unter macOS lösche auch den Log-Ordner `~/Library/Logs/ccode-kit`, falls er noch da ist.

## Weitere Informationen

[Problem melden](https://github.com/ZepiGit/CCode-Kit/issues) · [MIT-Lizenz](LICENSE) · [CCode Acceptable Use Policy](https://ccode.si/acceptable-use) · [ZCode Agent Kit](https://github.com/ZepiGit/ZCode-Agent-Kit), dieselbe Idee für ZCode
