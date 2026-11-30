# CCode-Kit
[English (original)](README.md) · **Deutsch**

Nutze die kostenlosen CCode-Modelle über einen lokalen Proxy im Coding-Assistenten deiner Wahl.

Das Kit startet einen kleinen Proxy auf deinem Rechner. Dein Assistent spricht mit einem lokalen API-Key mit diesem Proxy, und der Proxy leitet jede Anfrage mit einem deiner eigenen CCode-API-Keys an CCode weiter. Du behältst deinen Assistenten und nutzt dein vorhandenes CCode-Kontingent. Der Proxy spricht das OpenAI-Chat-Completions-Format. Jeder Client, der eine Base-URL, einen API-Key und eine Modell-ID annimmt, kann ihn verwenden.

## Schritt 1 — Prüfen, was du brauchst

- Einen oder mehrere eigene CCode-API-Keys.
- [Node.js 24 oder neuer](https://nodejs.org/). Prüfen mit `node --version`.
- Einen Coding-Assistenten oder Client, der OpenAI Chat Completions spricht (`POST /v1/chat/completions`).

Das Kit hat keine npm-Abhängigkeiten. Es wurde unter Linux gebaut und getestet.

## Schritt 2 — Kit installieren

```sh
npm install -g github:ZepiGit/CCode-Kit
```

Das installiert zwei gleichwertige Befehle: `cckit` und den Alias `ccode-kit`.

<details>
<summary>Stattdessen aus einem Klon installieren</summary>

```sh
git clone https://github.com/ZepiGit/CCode-Kit.git
cd CCode-Kit
npm install -g .
```

`npm link` geht auch. Mit `npm test` im Klon läuft die Testsuite.

</details>

## Schritt 3 — Keys hinzufügen und Proxy starten

Füge einen Key unter einem Namen deiner Wahl hinzu. Der Key wird verdeckt abgefragt:

```sh
cckit keys add main
```

Für weitere Keys mit anderen Namen wiederholen. Um einen Key aus einer Pipe zu lesen, nimm `--stdin`:

```sh
printf '%s\n' "$CCODE_API_KEY" | cckit keys add second --stdin
```

Starte den Proxy. Er läuft im Vordergrund, bis du Strg-C drückst:

```sh
cckit start
```

```text
CCode-Kit proxy is running.
Chat Completions base URL: http://127.0.0.1:8467/v1
Run "cckit connection --port 8467" to print the base URL and local API key.
Model discovery runs at startup; stored key changes need a restart.
```

In einem zweiten Terminal die Verbindungsdaten ausgeben:

```sh
cckit connection
```

```text
Chat Completions base URL: http://127.0.0.1:8467/v1
Local API key: cckit_<dein lokaler Proxy-Key>
```

## Schritt 4 — Eine erste Anfrage senden

```sh
curl -sS http://127.0.0.1:8467/v1/chat/completions \
  -H "Authorization: Bearer cckit_<dein lokaler Proxy-Key>" \
  -H "content-type: application/json" \
  -d '{"model":"glm-5.3-flash-free","messages":[{"role":"user","content":"Reply with ok"}]}'
```

Kommt `ok` zurück, arbeiten Key, Proxy und CCode zusammen. `GET /v1/models` listet die Modelle, die du nutzen kannst.

## Schritt 5 — Im Assistenten verwenden

Trage in den Einstellungen deines Assistenten für einen eigenen OpenAI-kompatiblen Anbieter drei Werte ein:

| Einstellung | Wert |
| --- | --- |
| Base-URL | `http://127.0.0.1:8467/v1` |
| API-Key | der lokale Key aus `cckit connection` |
| Modell | eine der IDs aus `GET /v1/models` |

Am 30.11.2026 bot CCode diese sieben kostenlosen Modelle an: `glm-5.3-free`, `glm-5.4-free`, `glm-5.3-flash-free`, `kimi-k3.1-pro-free`, `deepseek-v4.1-flash-free`, `qwen-4-max-free` und `qwen-3.8-max-free`. Die Liste ändert sich; der Proxy bietet immer an, was CCode beim Start anbietet.

Der Proxy bietet nur Chat Completions an. Assistenten, die die Anthropic-Messages-API oder die OpenAI-Responses-API voraussetzen, können ihn nicht direkt nutzen.

## Der Proxy

```sh
cckit start                  # auf 127.0.0.1:8467 starten
cckit start --port 9000      # auf einem anderen Port starten
cckit connection             # Base-URL und lokalen Key ausgeben
cckit keys list              # Key-Namen auflisten, nie die Keys
cckit keys remove <name>     # einen Key entfernen
```

Key-Änderungen gelten nach einem Neustart des Proxys.

<details>
<summary>Modellkatalog, Key-Rotation und Fehler</summary>

**Modellkatalog.** Beim Start fragt der Proxy mit jedem gespeicherten Key den Modellkatalog von CCode ab und behält die Modelle, deren ID auf `-free` endet. Jedes Modell wird mit CCodes eigenen Metadaten ausgeliefert, unverändert: Kontextfenster, maximale Ausgabe, Preise und Fähigkeiten. Neue Modelle erscheinen beim nächsten Start, Modelle, die CCode nicht mehr anbietet, verschwinden. Ein Modell wird nur über einen Key geschickt, in dessen Katalog es stand. Kann kein Key den Katalog lesen, startet der Proxy nicht und nennt den Grund.

**Key-Rotation.** Jede Anfrage nutzt den ersten gespeicherten Key ohne Cooldown. Meldet CCode, dass das Nutzungslimit eines Keys erreicht ist, bekommt der Key einen Cooldown bis zu der Reset-Zeit, die CCode dafür angibt (aus den `x-ccode-limit-*`-Antwort-Headern oder aus `GET /v1/limits`), und die Anfrage geht an den nächsten Key. Auch eine erfolgreiche Antwort, die ein aufgebrauchtes Zeitfenster zeigt, setzt den Key auf Cooldown. Haben alle Keys Cooldown, antwortet der Proxy mit HTTP 429 `insufficient_quota` und einem `Retry-After`-Header, der auf den frühesten Reset zeigt. Cooldowns liegen nur im Speicher und enden, wenn der Proxy stoppt.

**Fehler.** Andere Fehler von CCode werden mit ihrem HTTP-Status und ihrem Fehlercode weitergegeben, zum Beispiel `rate_limit_exceeded` oder `concurrency_limit_exceeded`. Der Proxy schreibt eine eigene Fehlermeldung. Von CCodes Headern wird nur ein numerischer `Retry-After` weitergegeben.

**Streaming und Grenzen.** Gestreamte (`"stream": true`) und normale Antworten werden unverändert durchgereicht. Request-Bodys sind auf 16 MiB begrenzt. Trennt dein Client die Verbindung, wird die Anfrage an CCode abgebrochen.

</details>

## Hilfe

- **`No CCode API keys stored`:** einen Key mit `cckit keys add <name>` hinzufügen.
- **`model discovery failed for all N key(s)`:** die Keys prüfen. Die Meldung nennt HTTP-Status und Fehlercode jedes Fehlschlags, nie den Key.
- **`model_not_found` vom Proxy:** die Modell-ID steht nicht im aktuellen Katalog. `GET /v1/models` prüfen und den Proxy neu starten, falls CCode seit dem Start Modelle hinzugefügt hat.
- **HTTP 429 `insufficient_quota`:** alle Keys haben Cooldown. Die Zeit aus `Retry-After` abwarten oder einen weiteren Key hinzufügen.
- **HTTP 401 `invalid_api_key` vom Proxy:** dein Client schickt den falschen lokalen Key. Erneut aus `cckit connection` kopieren.
- **HTTP 401 `upstream_invalid_api_key`:** CCode hat einen deiner gespeicherten Keys abgelehnt. Entfernen und den aktuellen hinzufügen.
- **`Another cckit process holds the state lock`:** ein anderer `cckit keys`-Befehl läuft. Läuft keiner, die in der Meldung genannte Lock-Datei löschen.

## Vor der Nutzung

- **Der Proxy gibt sich als CCode-App aus.** CCode liefert die kostenlosen Modelle nur an Anfragen aus der eigenen App, die auf der Bun-Laufzeit läuft. Deshalb sendet der Proxy Buns User-Agent. Er nutzt dieselben Endpunkte und dasselbe Anfrageformat wie die App und rührt die Nutzungslimits nicht an: CCode setzt sie pro Key durch. CCode behandelt API-Nutzung aus anderen Tools als Funktion bezahlter Tarife (Fehlercode `plan_required`), und Abschnitt 3 der [Acceptable Use Policy](https://ccode.si/acceptable-use) verbietet, Tarifgrenzen zu umgehen. Abschnitt 5 nennt Key-Sperrung und Kontoschließung als mögliche Folgen. Free-Plan-Keys über diesen Proxy zu nutzen, ist deine Entscheidung und dein Risiko.
- **Keys liegen im Klartext** in `~/.config/ccode-kit/state.json` (oder `$XDG_CONFIG_HOME/ccode-kit/state.json`), nur für deinen Benutzer lesbar. Der lokale Proxy-Key steht in derselben Datei. Gib ihn nie weiter.
- **Der Proxy lauscht nur auf 127.0.0.1** und lehnt jede Anfrage ohne den lokalen Key ab. Er liest nicht die gespeicherten Zugangsdaten der CCode-App, installiert keinen Dienst und ändert nicht die Konfiguration deines Assistenten.

## Kit aktualisieren oder entfernen

**Aktualisieren:** Proxy stoppen und den Installationsbefehl erneut ausführen:

```sh
npm install -g github:ZepiGit/CCode-Kit
```

Deine Keys und der lokale Proxy-Key bleiben erhalten.

**Entfernen:** Proxy stoppen, dann:

```sh
npm uninstall -g ccode-kit
rm -r ~/.config/ccode-kit
```

Der zweite Befehl löscht deine gespeicherten Keys und den lokalen Proxy-Key.

## Weitere Informationen

[Problem melden](https://github.com/ZepiGit/CCode-Kit/issues) · [CCode Acceptable Use Policy](https://ccode.si/acceptable-use) · [ZCode Agent Kit](https://github.com/ZepiGit/ZCode-Agent-Kit), dieselbe Idee für ZCode
