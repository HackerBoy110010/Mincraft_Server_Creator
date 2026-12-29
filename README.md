# Minecraft Server Creator

SSH-freundlicher Minecraft-Server-Manager mit einfachem Python-Textmenü. Das Repository befindet sich in einer frühen Umsetzungsphase.

## Desktop-Dashboard (integrierte Beta)

`MCSC Desktop` ist eine installierbare Electron-App für Windows und CachyOS/Arch. Sie verbindet sich direkt per SSH mit dem Ubuntu-Server und bietet Serverstatus, systemd-Aktionen, Logs, Serveroptionen, Spielerrechte, Modrinth-Suche, einen Datapack-Rezept-Creator und einen profilbegrenzten Dateimanager. Der Dateitransport läuft über die authentifizierte SSH-Bridge (stdio-JSON), nicht über einen zusätzlichen Serverdienst oder Port.

Vor der ersten Verbindung muss auf Ubuntu die MCSC-CLI mit `mcsc dashboard-bridge --stdio` verfügbar sein (`mcsc` im PATH oder `~/.venvs/mcsc-beta/bin/mcsc`). Die Desktop-App kann später nach ausdrücklicher Bestätigung auch **das MCSC-Python-Paket** in seiner aktiven virtuellen Umgebung aktualisieren; Minecraft-Serverdateien, Welten und Mods bleiben davon unberührt. Vor Live-Aktionen prüft sie Profil-Slug und Serverpfad; Änderungen am Minecraft-Server erfolgen nur nach sichtbarer Bestätigung.

SSH-Anmeldung unterstützt den lokalen OpenSSH-Agent, Schlüsseldateien aus `~/.ssh/config` oder den üblichen `~/.ssh/id_ed25519`-, `id_ecdsa`- und `id_rsa`-Schlüssel sowie SSH-Passwortanmeldung. Einfache Host-Aliase, `HostName`, `Port`, `IdentityFile`, `IdentityAgent` und `Include` aus der OpenSSH-Konfiguration werden gelesen; `ProxyCommand` und `ProxyJump` werden aus Sicherheitsgründen abgelehnt. Beim ersten Kontakt muss der SHA-256-Hostfingerabdruck außerhalb der App geprüft werden. Schlüssel-Passphrasen bleiben nur während der Anmeldung im Arbeitsspeicher. SSH-Passwörter kannst du nach erfolgreicher Anmeldung optional mit `Electron safeStorage` durch die Betriebssystem-Verschlüsselung auf diesem Gerät merken lassen; sie werden nie im Verbindungsprofil im Klartext gespeichert und sind an Host, Benutzername und Port gebunden. Unter Linux wird nur ein unterstützter GNOME-Keyring/libsecret- oder KWallet-Backend akzeptiert; `basic_text`, `unknown` und andere unsichere Fallbacks werden abgelehnt. Private Schlüssel werden nicht auf den Server kopiert.

Dateizugriffe sind auf das ausgewählte MCSC-Serverprofil beschränkt. Symlinks werden nicht verfolgt; Uploads werden blockweise mit SHA-256 geprüft; bestätigtes Überschreiben erstellt eine Sicherung; Löschen verschiebt in einen wiederherstellbaren Papierkorb; Textdateien werden mit Konfliktprüfung gesichert. Downloads schreibt die App schrittweise in eine lokal ausgewählte Datei und veröffentlicht sie erst nach erfolgreicher SHA-256-Prüfung.

Die Oberfläche nutzt `@carbon/react`, `@carbon/icons-react` und die offiziellen Carbon-Themes. Als Theme-Paar ist `White/G100` gewählt; unter **Erscheinungsbild** bleibt `G10/G90` als visuelle Alternative verfügbar. Die Auswahl des hellen oder dunklen Modus wird lokal über App-Neustarts hinweg beibehalten.

```bash
npm install
npm run dev                 # Browser-Vorschau (keine SSH-Funktionen)
npm run build               # TypeScript-Prüfung und Produktions-Frontend
npm run test:desktop        # Desktop-Sicherheit, SSH-Anmeldung/-Konfiguration, Download-Speicher + Datapack-Generator
npm run desktop:dev         # Electron-Entwicklungsshell mit Vite
npm run dist:win            # Windows-Installer (auf Windows bauen)
npm run dist:linux          # AppImage und .deb (Linux)
PYTHONPATH=src python -m unittest discover -s tests -v
```

### Windows herunterladen, installieren und aktualisieren

Im [GitHub-Release v0.2.16](https://github.com/HackerBoy110010/Mincraft_Server_Creator/releases/tag/v0.2.16) findest du den Windows-Installer `MCSC.Dashboard.Setup.0.2.16.exe`. Für spätere Versionen lädst du unter **GitHub → Releases** jeweils den Installer `MCSC.Dashboard.Setup.<Version>.exe` herunter und startest ihn. Der Installer wird im Release-Workflow für Windows gebaut. Bei veröffentlichten Updates prüft die installierte Windows-App beim Start und zusätzlich über **Serveroptionen → Windows-App aktualisieren** nach einer stabilen Version. Du entscheidest, wann der Download startet und wann die App für die Installation neu gestartet wird. In-App-Updates sind derzeit für veröffentlichte Windows-Installer vorgesehen, nicht für die Browser-Vorschau oder den Entwicklungsmodus.

Zum Bauen aus dem Quellcode brauchst du unter Windows Git sowie Node.js 22.12+ (oder 20.19+). In PowerShell im Projektordner:

```powershell
npm ci
npm run dist:win
```

Der NSIS-Installer wird im Ordner `release/` erzeugt. Der aktuelle Arbeitsbranch muss dafür zuerst veröffentlicht werden. Ohne Code-Signing-Zertifikat kann Windows eine SmartScreen-Warnung anzeigen; prüfe den Herausgeber und lade Installer ausschließlich aus dem offiziellen GitHub-Release.

### MCSC-CLI auf Ubuntu aktualisieren

Nach einer SSH-Verbindung kannst du unter **Serveroptionen → MCSC auf Ubuntu aktualisieren** nach dem neuesten stabilen MCSC-Release suchen. Nach deiner Bestätigung lädt die Desktop-App das offizielle Python-Wheel herunter, prüft dessen SHA-256 und überträgt es über die bestehende SSH-Verbindung. Auf Ubuntu wird ausschließlich die aktive MCSC-Installation in einer virtuellen Python-Umgebung mit `pip` aktualisiert — ohne `sudo` und ohne zusätzlichen Netzwerkport. Fehlende, im Wheel deklarierte Abhängigkeiten bezieht `pip` ausschließlich über `https://pypi.org/simple` und nur als Wheels; dafür benötigt Ubuntu HTTPS-Zugriff auf PyPI, aber keinen GitHub-Downloadzugriff. Die Minecraft-Serverdateien, Welten, Mods und laufende systemd-Dienste werden nicht geändert. Danach trennt die App die SSH-Bridge; verbinde erneut, damit die neue MCSC-Version geladen wird.

Globale Python-Installationen werden absichtlich nicht automatisch überschrieben. Die Windows-App benötigt Zugriff auf GitHub; die aktive CLI muss in einer `venv` mit `pip` liegen. Für den ersten öffentlichen Release oder eine Installation außerhalb einer `venv` ist weiterhin eine manuelle Aktualisierung erforderlich. Ein Release muss mit demselben `vX.Y.Z`-Tag sowohl die Desktop-App als auch das Python-Paket veröffentlichen.

Wenn eine bestehende CLI nach einem Update mit `ModuleNotFoundError: No module named 'yaml'` startet, kannst du die fehlende Abhängigkeit ausschließlich in der MCSC-venv reparieren:

```bash
"$HOME/.venvs/mcsc-beta/bin/python" -m pip --isolated install --index-url https://pypi.org/simple --only-binary=:all: 'PyYAML>=6.0,<7'
```

Beim Verbindungsformular werden Anzeigename, SSH-Alias/Host, Ubuntu-Benutzer, SSH-Port, MCSC-Profil, Serverpfad und SSH-Anmeldemethode (Agent/Schlüsseldatei oder Passwort) hinterlegt. Für Passwortanmeldung kannst du die Option **Nach erfolgreicher Anmeldung sicher auf diesem Gerät merken** aktivieren; beim nächsten Verbinden wird das verschlüsselte Passwort automatisch verwendet. Über dieselbe Checkbox kannst du es wieder entfernen. Ist der Betriebssystem-Schlüsselbund nicht sicher verfügbar, bleibt das Speichern deaktiviert und das Passwort muss erneut eingegeben werden. Der bekannte Profilpfad `/home/erik/MinecraftServers/eriks-server` ist vorausgefüllt. Keine IP-Adresse, Schlüsseldatei, Passphrase oder Zugangsdaten in den Chat einfügen.

### Backups, Versionswechsel und Geyser-Einstellungen

Im Dashboard gibt es einen allgemeinen Backup-Knopf in der Übersicht und in den Serveroptionen. Für eine konsistente Sicherung muss der systemd-Dienst sicher gestoppt sein. Das vollständige Profilarchiv enthält Welt, Mods, Konfiguration und Serverdateien; `logs/` und ältere `backups/` werden ausgelassen. MCSC prüft das erzeugte gzip/tar-Archiv, bevor die Sicherung als erfolgreich gemeldet wird.

Bestehende Vanilla- und Fabric-Profile können unter **Serveroptionen → Server-Version ändern** direkt am selben Profil auf eine stabile offizielle Minecraft-Version umgestellt werden; bei Fabric ist zusätzlich ein stabiler Loader wählbar. Bei jeder tatsächlichen Änderung erstellt MCSC zuerst ein vollständiges, geprüftes Pflicht-Backup und bereitet den neuen Launcher getrennt vom aktiven Serverordner vor. Schlägt das Backup oder die Vorbereitung fehl, bleiben die Live-Versionsdateien unberührt. Schlägt der Austausch bzw. das Speichern der Profildaten fehl, versucht MCSC die vorherigen Launcherdateien und Metadaten wiederherzustellen; das Backup bleibt erhalten. Der Server muss gestoppt sein und wird nach dem Wechsel nicht automatisch gestartet. Mods und Geyser werden nicht mitaktualisiert. Prüfe ihre Kompatibilität; ein Downgrade kann die Welt beschädigen.

Für installierte Geyser-Fabric-Profile bietet **Serveroptionen** ein Formular für die in der vorhandenen `config.yml` erkannten MOTD-, Authentifizierungs-, Datenschutz- und Gameplay-Werte sowie einen vollständigen YAML-Editor für weitere Optionen. Schreibzugriffe benötigen einen gestoppten Server, eine aktuelle SHA-256-Prüfsumme und legen eine Sicherung der bisherigen Konfiguration an. Die Formularänderungen erhalten Kommentare und nicht unterstützte Schlüssel; der YAML-Editor prüft Syntax, doppelte Schlüssel und die Objektstruktur. Geyser selbst validiert erst beim Serverstart, ob die installierte Version jeden Schlüssel kennt. Geyser stellt keinen Schalter bereit, der Spieler-Chatnachrichten sperrt: `block-legacy-codes` filtert lediglich Bedrock-Formatierungscodes. Schreibrechte müssen über Minecraft bzw. eine dafür geeignete Servermod geregelt werden.

## Aktueller Funktionsumfang

- lokale Konfiguration und getrennte Serverprofile
- Erstkonfiguration mit Serverordner und globalen Port-Standardwerten; Werte lassen sich pro Profil überschreiben
- Installation von Vanilla, Fabric, Forge, NeoForge und Arclight aus den jeweiligen offiziellen Metadaten/Downloads; Arclight verlangt eine explizite Basis-Auswahl (Fabric/Forge/NeoForge)
- neueste stabile Version als Vorgabe; konkrete veröffentlichte Versionen können angegeben werden
- passende Java-Laufzeit über Adoptium/Temurin verwalten und SHA-256 vor dem Entpacken prüfen
- Forge-/NeoForge-Installer verwenden verifizierte offizielle Installer-Dateien; systemd startet deren erzeugte `unix_args.txt` statt eines Vanilla-JARs
- Arclight lädt nur stabile passende Release-JARs vom offiziellen GitHub-Projekt; veröffentlichte SHA-256-Digests werden geprüft
- EULA-Zustimmung ausdrücklich vor dem ersten Start
- Start/Stop/Status über einen systemd-Benutzerdienst; optionaler Autostart nach Host-Neustart
- Portkonfliktprüfung und Anzeige von LAN-/öffentlicher IP mit konfigurierten Endpunkten
- geführte `server.properties`-Einstellungen für MOTD, Spielerlimit, Schwierigkeit, Spielmodus, PvP, Whitelist und Sichtweiten
- manuelle vollständige, geprüfte Backups gestoppter Serverprofile (Dashboard und CLI; `logs/` und ältere `backups/` werden ausgelassen)
- In-place-Minecraft-/Fabric-Versionswechsel für bestehende Vanilla- und Fabric-Profile mit verpflichtendem Vollbackup, gestopptem Server und Rollback-Versuch
- sichere Welt-Neugenerierung bei gestopptem Server: fragt vor jedem Reset nach einem Profil-Backup und unterstützt optionale Seeds
- lokales RCON nur über `127.0.0.1`, mit Passwortdatei und restriktiven Rechten
- Online-Spielerliste und Live-Spielerdaten; Inventar lesen sowie einzelne Plätze bei Vanilla 1.17+ ändern
- Mod-/Plugin-/Datapack-Suche und Installation aus Modrinth und CurseForge mit Minecraft-Version-/Loaderfiltern, Prüfsummen und getrennten Zielordnern; Datapacks landen in `<level-name>/datapacks/` (Standardwelt `world`)
- Datapack-Rezept-Creator mit 3×3-Raster, geformten und formlosen Rezepten, erklärter Block-/Item-/Tag-Auswahl und durchsuchbarem Java-Itemkatalog (1.657 Vanilla-Items, davon 1.128 Block-Items) mit Icons aus Vanilla-Texturen und Blockmodellen; deutsche/englische Namen, einstellbare Ausgabemenge, Item-Tags, mehrere Rezepte pro Pack, Minecraft-versiongerechtes JSON und ZIP-Export oder SHA-256-geprüfter Upload in die verbundene Welt
- Kataloginstallationen aus Modrinth und CurseForge wählen zuerst den neuesten kompatiblen stabilen Release; nur wenn keiner passt, kann eine Beta-/Alpha-Version als Fallback angeboten werden. CLI und Desktop verlangen dafür eine sichtbare Bestätigung; nichtinteraktive CLI-Aufrufe benötigen `--allow-prerelease` (oder die gezielten `--allow-beta`/`--allow-alpha`) und `--yes`
- sicherer Updater für ausschließlich MCSC-katalogverwaltete Mods: einzeln aktualisieren, stabile Versionen bevorzugen, Beta-/Alpha-Fallbacks erst nach Bestätigung verwenden, nach jedem Mod systemd und den Minecraft-Startmarker prüfen, bei Fehler automatisch zurücksetzen; Transaktions-Rollback bleibt verfügbar
- ein Fabric-Performance-Paket mit einem Befehl: prüft pro Mod die Minecraft-/Fabric-Kompatibilität und Modrinth-Seitenmetadaten; bevorzugt stabile serverfähige Releases ohne Client-Installationspflicht und verwendet Alpha nur, wenn kein passendes stabiles Release existiert; passende erforderliche Abhängigkeiten werden mit aufgenommen
- HTTPS-Server-Ressourcenpakete mit validiertem SHA-1-Format konfigurieren und optional für alle beitretenden Spieler verpflichtend machen
- Geyser-Fabric-Installation für reine Fabric-Profile auf der neuesten stabilen Minecraft-Version; passende stabile Fabric API wird automatisch ergänzt, Beta-Geyser nur nach ausdrücklichem Opt-in (`--allow-beta`)
- Geyser-NetherNet-Konfiguration für den Profilport nach dem ersten Serverstart; die Portnummer gilt dabei für TCP und UDP
- Geyser-Konfigurationsformular plus vollständiger YAML-Editor in den Serveroptionen; YAML-Syntax, doppelte Schlüssel, SHA-256-Dateikonflikte und Konfigurationssicherungen werden geprüft
- Python-Quellinstallation, interaktives Terminalmenü und JSON-Lines-Bridge für die Desktop-App (stdio über eine bestehende SSH-Sitzung)
- Electron-Dashboard mit Verbindung, Fingerabdruck-Pinning, Status/Logs, bestätigten Serveraktionen, allgemeinem Backup-Knopf, In-place-Versionswechsel mit Pflicht-Backup, Spielerrechten, Server-/Geyser-Einstellungen, erweitertem Geyser-YAML-Editor, Modrinth-Katalog mit Stable-first-Prerelease-Bestätigung, Datapack-Rezept-Creator, sicherer Dateiverwaltung, OS-verschlüsseltem optionalem SSH-Passwortspeicher, persistentem Hell-/Dunkelmodus und bestätigten Updates für Windows-App sowie MCSC-Python-CLI auf Ubuntu

**Noch nicht live verifiziert:** Eine echte Verbindung zu einem Ubuntu-Server, Minecraft-Serveraktionen, das Laden eines erzeugten Datapacks in einem echten Minecraft-26.3-Server, Windows-/Arch-Installer, In-App-Updates und das MCSC-CLI-Fernupdate. ZIP-Struktur, Rezept-JSON und Formatwechsel des Datapack-Creators werden automatisiert getestet. Diese Sitzung kontaktiert oder verändert keinen Nutzer-Server. Der CurseForge-Katalog benötigt einen API-Schlüssel in `CURSEFORGE_API_KEY`; er wird nicht in der Serverkonfiguration gespeichert. Normale Kataloginstallationen zeigen Abhängigkeiten an, installieren sie aber nicht automatisch; nur das Performance-Paket löst notwendige Modrinth-Abhängigkeiten auf, sofern auch diese stabil, serverfähig und clientseitig optional sind. Plugins können nur für Arclight ausgewählt werden; Modrinth-Ergebnisse werden auf Bukkit-/Spigot-Dateien gefiltert. CurseForge kann Paper-only-Dateien nicht sicher herausfiltern. Da Arclight keine Paper-only-Kompatibilität dokumentiert, prüfe vor dem Start die Herstellerangaben. Lokales RCON für Live-Spielerliste und Moderation ist für Vanilla- und Fabric-Profile eingebunden, im echten Minecraft-Serverbetrieb aber noch nicht live getestet; detaillierte Spielerstatistiken und Inventarzugriff sind derzeit auf Vanilla beschränkt und betreffen nur online befindliche Spieler. Die Vanilla-, Fabric-, Forge-, NeoForge- und Arclight-Installer sowie Katalogfunktionen sind unit-getestet, aber echte Downloads und Serverstarts noch nicht live verifiziert. Forge/NeoForge führen den offiziellen Installer bei der Profilerstellung mit der passend verwalteten Temurin-JRE aus. Arclight verlangt die explizite Basis-Auswahl `fabric`, `forge` oder `neoforge`. Nicht unterstützte oder nicht kompatible Loader-Builds werden abgelehnt. Automatische Firewallregeln, endgültiges Löschen und Backup-Wiederherstellung sind nicht implementiert.

## Voraussetzungen

- Linux mit `systemd` auf Ubuntu für Serverdienst und MCSC-CLI
- Python 3.11 oder neuer auf Ubuntu
- Node.js 20.19+ oder 22.12+ und npm, wenn du die Desktop-App selbst bauen willst
- Internetzugang für Mojang-Metadaten und die gewählte Java-Laufzeit
- `systemctl --user`; damit der Dienst nach SSH-Abmeldung weiterläuft, muss systemd-Lingering einmalig aktiviert sein. Das Terminalprogramm fragt vorher und verwendet dafür `sudo loginctl enable-linger`.

Windows und Arch/CachyOS sind Desktop-Clients; der Minecraft-Server bleibt auf Ubuntu. Das Python-Servermanagement bleibt Linux/systemd-spezifisch.

## Installation aus dem öffentlichen Repository

```bash
git clone --branch arena/461d7229-mincraft-server-creator https://github.com/HackerBoy110010/Mincraft_Server_Creator.git mcsc-beta
cd mcsc-beta
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e .
mcsc
```

Für die Quellinstallation unter Windows wird die virtuelle Umgebung über `.venv\\Scripts\\activate` aktiviert. Die Desktop-App selbst wird mit `npm install` und den oben gezeigten `dist:*`-Befehlen gebaut.

## Desktop-Bridge auf Ubuntu bereitstellen

Die Desktop-App startet `mcsc dashboard-bridge --stdio` über SSH. Der Befehl spricht ausschließlich JSON-Zeilen über stdin/stdout und öffnet keinen Netzwerkport. Stelle sicher, dass die installierte MCSC-Version auf Ubuntu diesen Unterbefehl enthält. Die App sucht `mcsc` im nichtinteraktiven PATH und zusätzlich unter `~/.venvs/mcsc-beta/bin/mcsc`.

Für ein bestehendes Beta-venv kannst du den öffentlichen Branch aktualisieren:

```bash
source "$HOME/.venvs/mcsc-beta/bin/activate"
python -m pip install --upgrade --force-reinstall \
  "git+https://github.com/HackerBoy110010/Mincraft_Server_Creator.git@arena/461d7229-mincraft-server-creator"
mcsc dashboard-bridge --help
```

`--help` zeigt die CLI-Hilfe; der echte Bridge-Aufruf wird intern von MCSC Desktop mit `--stdio` gestartet. Das Minecraft-Serverprogramm und seine Spielweltdaten installiert oder aktualisiert die Desktop-App nicht. Ein MCSC-CLI-Release lässt sich nach Prüfung und ausdrücklicher Bestätigung über **Serveroptionen → MCSC auf Ubuntu aktualisieren** einspielen.

## Erststart und Ports

`mcsc` öffnet das Textmenü. Beim ersten Lauf fragt `mcsc setup` nach dem Speicherordner und globalen Port-Standardwerten:

- Java: TCP (Standard 25565)
- Bedrock/Geyser: Portnummer (Standard 19132, optional; mit NetherNet benötigt Geyser dieselbe Portnummer über TCP und UDP)
- Simple Voice Chat: UDP (Standard 24454, optional)

Beim Anlegen eines Servers kann man die Werte übernehmen oder pro Serverprofil ändern. Das Setzen dieser Ports öffnet weder die Betriebssystem-Firewall noch den Heimrouter. Routerweiterleitung und lokale Firewallregeln bleiben manuell. Geyser-Fabric kann mit `mcsc geyser install <server>` installiert werden; die passende stabile Fabric API wird dabei automatisch ergänzt. Für den aktuellen 26.3-Build ist eine ausdrückliche Beta-Zustimmung erforderlich (im Terminal bestätigen, nichtinteraktiv `--allow-beta --yes`). Nach dem ersten Serverstart die Geyser-Konfiguration anlegen lassen, den Server stoppen und `mcsc geyser configure <server>` ausführen. Mit NetherNet müssen TCP und UDP auf dem Bedrock-Port erreichbar sein. Simple Voice Chat muss separat installiert und konfiguriert werden.

`mcsc configure <server>` führt durch die üblichen Spieleinstellungen. Der Server muss dafür gestoppt sein; Änderungen werden beim nächsten Start übernommen.

### Start- und Maximal-RAM einstellen

Unter **Serveroptionen → Start- und Maximal-RAM** kannst du bei gestopptem Server `-Xms` (anfänglicher/minimaler Java-Heap) und `-Xmx` (maximaler Java-Heap) getrennt einstellen. Das Minimum muss mindestens 512 MB und darf nicht größer als das Maximum sein; `-Xmx` muss mindestens 1024 MB betragen. Die gespeicherten Werte werden beim nächsten Start in den systemd-Startbefehl übernommen; MCSC startet den Server nicht automatisch neu. Bestehende Profile ohne manuell gespeichertes Minimum behalten zunächst ihre bisherige berechnete `-Xms`-Vorgabe.

`-Xmx` begrenzt nur den Java-Heap, nicht den gesamten Speicher des Dienstes. Native JVM-Daten und Betriebssystem benötigen zusätzliche Reserve. Setze deshalb das Maximum nicht auf den gesamten physischen RAM des Hosts.

### Optionaler Garbage Collector ZGC (Java 21+)

MCSC verwendet standardmäßig den Java-Standard-Garbage-Collector. ZGC ist pro Serverprofil optional: Öffne **Serveroptionen → Garbage Collector**, wähle **ZGC mit Heap-Uncommit testen** und speichere die Auswahl bei gestopptem Server. Die Einstellung gilt beim nächsten Start; MCSC startet den Server nicht automatisch neu. Bestehende Profile bleiben nach dem Update standardmäßig bei ihrem bisherigen Java-Standard.

Wenn ZGC ausdrücklich aktiviert ist, ergänzt MCSC `-XX:+UseZGC -XX:+ZUncommit -XX:ZUncommitDelay=30`. Java 21 und 22 erhalten zusätzlich `-XX:+ZGenerational`; ab Java 23 ist generational ZGC Standard, und ab JDK 24 ist dieser Umschalter entfernt. Das Profil-Limit `-Xmx` bleibt unverändert. Wenn kein eigenes Minimum gesetzt wurde, verwendet MCSC die bisherige berechnete `-Xms`-Vorgabe (ohne ZGC höchstens 1 GiB, mit ZGC höchstens 2 GiB); ein ausdrücklich über den RAM-Regler gesetzter `-Xms`-Wert hat Vorrang und darf höchstens `-Xmx` entsprechen. Java-Versionen unter 21 können ZGC nicht aktivieren.

ZGC ist keine Garantie für bessere Leistung oder einen fest begrenzten Live-Speicherverbrauch. Uncommit kann nur nicht mehr benötigte Heap-Seiten nach Ablauf der Verzögerung freigeben; bei Last kann die JVM den Heap wieder vergrößern. Die Dashboard-RAM-Anzeige misst den aktuellen systemd-Dienstverbrauch einschließlich nativer JVM-/Prozessdaten, nicht ausschließlich den belegten Java-Heap. Wenn ZGC auf deinem Server Leistung oder RAM verschlechtert, deaktiviere es für das Profil; die Änderung gilt beim nächsten Start.

Bei Forge/NeoForge respektiert MCSC eine ausdrücklich in `user_jvm_args.txt` gesetzte Garbage-Collector-Auswahl und ergänzt dann keine eigenen ZGC-Flags.

### Welt neu generieren

`mcsc world regenerate <server>` setzt Oberwelt, Nether und End zurück. Der Server muss gestoppt sein. Interaktiv fragt MCSC nach einem optionalen Seed (leere Eingabe = zufälliger Seed), fragt bei jedem Reset, ob vorher ein vollständiges Server-Backup erstellt werden soll, und verlangt zur Sicherheit die Eingabe des Profil-Slugs. Ein Reset entfernt Weltdateien, Spielerfortschritt und Datapacks der Welt; Servereinstellungen und Mods bleiben erhalten. Weltgenerierungs-Datapacks daher nach dem Reset erneut installieren und vor dem nächsten Start verfügbar machen. Ohne Seed wird ein eventuell gespeicherter Seed gelöscht, damit Minecraft zufällig generiert.

Für nichtinteraktive Aufrufe müssen Backup-Entscheidung und Bestätigung ausdrücklich angegeben werden:

```bash
mcsc world regenerate zuhause --seed "12345" --backup --yes
mcsc world regenerate zuhause --no-backup --yes
```

```bash
mcsc setup
mcsc create zuhause --type vanilla --version latest
# Arclight benötigt eine ausdrückliche Basis-Auswahl:
mcsc create hybrid --type arclight --arclight-loader forge --version latest
mcsc list
mcsc start zuhause
mcsc status
mcsc configure zuhause
mcsc logs zuhause
mcsc backup zuhause
mcsc stop zuhause
mcsc rcon enable zuhause
mcsc start zuhause
mcsc rcon players zuhause
mcsc rcon stats zuhause Steve
mcsc rcon inventory zuhause Steve
# Beispiel: --yes bestätigt explizit; ändert nur einen ONLINE-Spieler
mcsc rcon set-item zuhause Steve 0 minecraft:diamond 1 --yes
mcsc stop zuhause
# Katalogdateien nur bei gestopptem Server; install fragt vor dem Download nach Bestätigung:
mcsc catalog search zuhause minimap --source modrinth --kind mod
mcsc catalog install zuhause PROJEKT_ID --source modrinth --kind mod
mcsc catalog search zuhause terrain --source curseforge --kind datapack
mcsc catalog install zuhause PROJEKT_ID --source curseforge --kind datapack
mcsc catalog list zuhause
mcsc rcon disable zuhause
mcsc ip
```

Beim ersten Start zeigt das Programm die Minecraft-EULA an und schreibt `eula=true` nur nach ausdrücklicher Zustimmung. Java- und Serverdateien werden nicht mit Root-Rechten installiert. Für Lingering fragt das Programm gesondert nach einer `sudo`-Bestätigung.

## Verzeichnisse

- Konfiguration: `$XDG_CONFIG_HOME/mcsc/config.json` (standardmäßig `~/.config/mcsc/config.json`)
- verwaltete Java-Laufzeiten: `$XDG_DATA_HOME/mcsc/runtimes` (standardmäßig `~/.local/share/mcsc/runtimes`)
- Serverprofile: standardmäßig `~/MinecraftServers/<profil>/`

Jedes Profil enthält eigene Serverdateien, `server.properties`, Logs, Mods-/Plugin-Ordner, die Welt mit ihrem `datapacks/`-Unterordner und Backups. Zugangsdaten und private Welten gehören nicht ins Repository.

## Netzwerk und Sicherheit

Das Programm zeigt lokale und öffentliche IP sowie konfigurierte TCP-/UDP-Endpunkte. Eine angezeigte öffentliche Adresse beweist nicht, dass Verbindungen von außen funktionieren: Routerweiterleitung, Provider-CGNAT, IPv6 und Firewallregeln können den Zugriff verhindern. Die optionale öffentliche IP-Abfrage verwendet einen externen IP-Echo-Dienst.

RCON wird standardmäßig nicht aktiviert und kann für Vanilla- und Fabric-Profile eingerichtet werden. `mcsc rcon enable <server>` muss bei gestopptem Server ausgeführt werden; es bindet RCON ausdrücklich an `127.0.0.1`, wählt den lokalen Standardport 25575 und speichert das erzeugte Passwort unter `config/rcon-password` mit Dateirechten `0600`. Die Live-Spielerliste (`players`) und moderierte Spieleraktionen nutzen RCON für Vanilla/Fabric. Die CLI-Befehle `stats` und `inventory` sind derzeit auf Vanilla ab Minecraft 1.13 begrenzt; `set-item` ist für Vanilla ab 1.17 verfügbar. Beim `set-item` sind die Plätze 0–8 die Hotbar und 9–35 das Hauptinventar. Die Tools adressieren nur online befindliche Java-Spieler; Offline-Inventare werden nicht gelesen oder verändert. Inventaränderungen sind versions-/servertypgeprüft und schlagen geschlossen fehl, ohne den Serverbetrieb zu sperren. Der RCON-Port darf nicht über Router oder Firewall veröffentlicht werden. Diese Integration wurde mit simuliertem RCON-Verkehr getestet, aber noch nicht an einem echten Minecraft-Server.

## Mods, Plugins und Datapacks

`mcsc catalog search <server> <suchbegriff> --source modrinth|curseforge --kind mod|plugin|datapack` sucht passend zur Minecraft-Version und – bei Mods/Plugins – zum Loader des Profils. Mods können auf Fabric, Forge, NeoForge und den entsprechenden Arclight-Basen installiert werden; Plugins nur auf Arclight. Datapacks sind weltbezogen und werden in `<level-name>/datapacks/` installiert. Das Programm liest `level-name` aus `server.properties`; fehlt die Einstellung, gilt `world`. Der Weltordnername darf kein Pfad sein.

### Datapack-Rezept-Creator

Unter **Datapack-Creator** baust du mehrere Rezepte in einem Java-Datapack: geformt mit einem 3×3-Raster oder formlos, mit Item-IDs und Tags wie `#minecraft:planks`. Der Creator erstellt das nötige `pack.mcmeta`, passt Rezeptpfad und JSON-Schema an die Minecraft-Version des verbundenen Profils an und erzeugt ein ZIP. Du kannst es lokal speichern oder bei gestopptem Server mit SHA-256-Prüfung direkt nach `<level-name>/datapacks/` übertragen. Fehlt der Welt- oder `datapacks`-Ordner, wird er nach deiner Bestätigung angelegt; ein vorhandenes ZIP wird nur mit Bestätigung und Sicherung ersetzt. Der Server startet nicht automatisch. Danach `/reload` ausführen und das Rezept bei Bedarf mit `/recipe give @s bienen:voller_bienenstock` im Rezeptbuch freischalten.

Die Vorlage **Volles Bienenhaus** verwendet Blumen, `minecraft:honeycomb` und unten `#minecraft:planks`. Auf Minecraft 26.3 erzeugt sie ein `minecraft:beehive` mit Honigstand 5 und drei gespeicherten Bienen. Honigstand, Bienenanzahl und die Ausgabemenge (1–64) kannst du im Creator ändern. Auf älteren Minecraft-Versionen, die diese Item-Komponenten nicht unterstützen, werden die nicht verfügbaren Optionen gesperrt.

Minecraft-Datapack-Rezepte können Eingaben nur nach Item-ID oder Item-Tag prüfen, nicht nach Item-Daten wie dem Honigstand oder der Bienenanzahl eines Bienenstocks. Ein leeres und ein gefülltes Bienenhaus zählen daher als dieselbe Zutat. Solche Eingabe-Bedingungen erfordern ein Server-Plugin oder einen Mod.

`catalog install` bevorzugt die neueste kompatible stabile JAR-Datei bzw. für Datapacks eine ZIP-Datei. Nur wenn kein passender stabiler Release existiert, kann Modrinth oder CurseForge Beta/Alpha als Fallback anbieten. Interaktiv zeigt MCSC Kanal, Version und Datei vor einer separaten Bestätigung; nichtinteraktive Prerelease-Aufrufe benötigen zusätzlich zu `--yes` die ausdrückliche Option `--allow-prerelease` (oder `--allow-beta`/`--allow-alpha`). Verfügbare SHA-1/SHA-512/MD5-Prüfsummen werden geprüft und vorhandene Dateien nicht überschrieben. Datapack-ZIPs müssen `pack.mcmeta` mit einem erkennbaren Format-Eintrag direkt im ZIP-Stammverzeichnis enthalten. Der Server muss während der Installation gestoppt sein. MCSC führt selbst kein `/datapack enable` aus. Bei bestehenden Welten nach dem Start `/datapack list available` prüfen und, falls nötig, `/datapack enable file/<Dateiname>` ausführen. Bei einer neuen Welt Datapacks, die die Weltgenerierung ändern, nach einem Reset und vor dem ersten Serverstart installieren. Installationsdaten werden in `config/catalog-installed.json` vermerkt; `mcsc catalog list <server>` zeigt sie an.

In der Desktop-App unter **Bibliothek → Installierte Bibliotheksdateien** lassen sich katalogverwaltete Mods und Datapacks einzeln aktualisieren. Das Update bevorzugt die neueste kompatible stabile Version und erstellt eine Rückfallsicherung. Gibt es keine passende stabile Version, zeigt MCSC den Beta-/Alpha-Build und verlangt vor dem Ersetzen eine eigene Bestätigung. Der Dienst muss vor dem Klick sicher gestoppt sein. Für den Starttest eines Mod-Updates startet MCSC den Server kurz und stoppt ihn anschließend wieder; ein Datapack-ZIP wird am bisherigen Pfad ersetzt, aber nicht automatisch mit `/reload` oder `/datapack enable` aktiviert. Manuell abgelegte Dateien und Plugins sind nicht über diese Einzelupdate-Schaltfläche aktualisierbar.

Bei Modrinth kann `--version-id <ID>` eine konkrete kompatible Version festpinnen. `--allow-beta` und `--allow-alpha` beschränken, welche Prerelease-Kanäle als Fallback in Frage kommen; `--allow-prerelease` erlaubt beide. Ein verfügbarer stabiler Build wird immer bevorzugt. Beim Mod-Updater gelten diese Optionen für alle katalogverwalteten Mods, nicht nur für einen einzelnen Mod: MCSC zeigt den vollständigen Plan samt Beta-/Alpha-Kanälen und verlangt vor Änderungen eine Bestätigung. Interaktive CLI-Aufrufe bieten Prerelease-Fallbacks ebenfalls erst nach erfolgloser Stabilsuche an. Modrinth und CurseForge unterstützen diesen Fallback; CurseForge verlangt weiterhin einen offiziellen API-Schlüssel als Umgebungsvariable `CURSEFORGE_API_KEY`, der ausschließlich im Request-Header verwendet und nicht gespeichert wird. Die CurseForge-Data-Packs-Kategorie wird dynamisch über die Kategorien-API aufgelöst, eine Kategorie-ID ist nicht fest im Programm hinterlegt. Die CurseForge-API bietet keinen verlässlichen Server-/Client-Filter für Mods, daher sind Herstellerangaben zu prüfen. Erforderliche Projektabhängigkeiten werden angezeigt, aber nicht automatisch installiert. Bei Plugins sind ebenfalls die Herstellerangaben zur Kompatibilität zu prüfen; Paper-only-Dateien werden nicht als Bukkit-/Spigot-kompatibel vorausgesetzt.

### Sichere Mod-Updates und Clumps

`mcsc mods update <server>` prüft nur Mods, die im Katalogmanifest `config/catalog-installed.json` als `kind: mod` verzeichnet sind. Vorhandene JARs werden gegen ihre Installationsprüfsumme geprüft; nicht katalogverwaltete Mods, Plugins, Datapacks und manuell abgelegte Dateien werden nicht verändert. Der Updater erstellt vor Änderungen eine private Transaktionssicherung der verwalteten Mod-Dateien und des Manifests. Interaktiv fragt er zusätzlich standardmäßig nach einem vollständigen Server-Backup; nichtinteraktiv muss die Entscheidung ausdrücklich mit `--backup` oder `--no-backup` getroffen werden. Beim vollständigen Backup zeigt MCSC den Fortschritt mit Prozent, gelesenen Bytes, Rate und aktuellem Archivpfad an. Ein Abbruch mit Strg+C entfernt ein noch unvollständiges Backup-Archiv. Auch die Mod-Aktualisierung meldet Fortschrittsleisten für Versionsprüfung, Rollback-Sicherung, Downloads und Abschlussprüfung; wenn der Downloadserver keine Dateigröße nennt, zeigt sie stattdessen die bereits geladenen Bytes. Während der Minecraft-Startprüfung erscheinen alle fünf Sekunden Fortschrittsmeldungen bis `Done (` erkannt wird.

Die Updates erfolgen einzeln: Nach jeder JAR wird der Server gestartet, systemd muss aktiv bleiben und `logs/latest.log` muss `Done (` melden. Schlägt ein Update fehl, wird nur diese Mod auf die gesicherte Datei und den vorherigen Manifeststand zurückgesetzt; dieser Stand wird ebenfalls gestartet und geprüft, bevor der Updater mit dem nächsten Mod fortfährt. Kann auch der Rollback-Stand nicht starten, werden alle Modänderungen der Transaktion zurückgesetzt und die Verarbeitung abgebrochen. Ein Abbruch mit Strg+C während Download oder Startprüfung setzt die ganze Mod-Update-Transaktion auf den gesicherten Zustand zurück. Der Updater stellt am Ende den ursprünglichen Laufzustand wieder her: ein zuvor laufender Server läuft wieder, ein zuvor gestoppter Server bleibt gestoppt. Ein fehlgeschlagener Mod wird nicht automatisch bei jedem Aufruf erneut aktualisiert.

```bash
# Interaktiv: Backup-Entscheidung und Updatebestätigung werden abgefragt
mcsc mods update eriks-server

# Beta-/Alpha-Fallbacks zulassen; stabile Builds behalten Vorrang (Opt-in gilt für alle verwalteten Mods)
mcsc mods update eriks-server --allow-prerelease

# Nichtinteraktiv: vollständiges Backup, Update und ausdrückliche Bestätigung
mcsc mods update eriks-server --backup --yes

# Explizit ohne vollständiges Server-Backup; Mod-Transaktionssicherung bleibt aktiv
mcsc mods update eriks-server --no-backup --yes

# Sicherungen ansehen und letztes Update (oder eine konkrete Transaktion) zurücksetzen
mcsc mods backups eriks-server
mcsc mods rollback eriks-server --yes
mcsc mods rollback eriks-server TRANSAKTIONS_ID --yes
```

Ein manuelles Mod-Rollback erfordert einen gestoppten Server und bricht ab, wenn die aktualisierten Dateien oder das Katalogmanifest seit dem Update verändert wurden. Es stellt nur Mod-JARs und das Katalogmanifest wieder her, nicht Weltdateien. Ein optional erstelltes vollständiges Profil-Backup bleibt separat unter `backups/` erhalten; eine automatisierte Wiederherstellung vollständiger Server-Backups gibt es noch nicht.

Clumps lässt sich über den vorhandenen Modrinth-Katalog installieren; MCSC wählt die neueste stabile Version, die zu Loader und Minecraft-Version des Profils passt:

```bash
mcsc mods install-clumps eriks-server
# Nichtinteraktiv:
mcsc mods install-clumps eriks-server --yes
```

Für Fabric und Minecraft 26.3 ist die passende stabile Clumps-Version 26.3.2 (Modrinth-Projekt `Wnxd13zP`). Das Projekt ist als Client-und-Server-Mod ausgewiesen; installiere bei Bedarf die passende Version auch in den Fabric-Clients.

### Fabric-Performance-Paket

Mit einem Befehl kannst du Lithium, FerriteCore, C2ME, Krypton, ModernFix und Chunky für ein reines Fabric-Serverprofil installieren:

```bash
mcsc performance install eriks-server
```

Der Server muss dafür bereits gestoppt sein. MCSC prüft zuerst alle sechs Mods und ihre nötigen Abhängigkeiten. Interaktiv zeigt es den vollständigen Plan und meldet fehlende Releases. Standardmäßig wird bei fehlenden Mods abgebrochen; du kannst dann ausdrücklich wählen, nur die verfügbaren kompatiblen Mods zu installieren. Das vollständige Server-Backup wird standardmäßig angeboten und zeigt den Fortschritt. Nichtinteraktiv musst du Backup-Entscheidung und Zustimmung angeben:

```bash
mcsc performance install eriks-server --backup --yes
# Oder ausdrücklich ohne vollständiges Backup:
mcsc performance install eriks-server --no-backup --yes
# Fehlende Mods auslassen und die verfügbaren kompatiblen installieren:
mcsc performance install eriks-server --allow-partial --backup --yes
```

MCSC bevorzugt stabile Modrinth-Releases für die Minecraft-Version und Fabric-Version des Profils. Nur wenn kein passendes stabiles, serverfähiges Release verfügbar ist, darf es als Fallback ein Alpha-Release verwenden; Beta-Dateien werden nie verwendet. Alpha-Fallbacks sind im Plan gekennzeichnet, der vor der Installation bestätigt wird. MCSC installiert nur Dateien, deren Server-Seite unterstützt wird und deren Client-Seite `optional` oder `unsupported` ist. **Die Option für eine Teilinstallation gilt nur für Paketmods ohne passendes stabiles oder Alpha-Release.** Sie ignoriert weder unbekannte/unsichere Client-/Server-Angaben noch fehlende erforderliche Abhängigkeiten: solche Sicherheitsprobleme brechen weiterhin das gesamte Paket ab. Erforderliche Abhängigkeiten müssen ebenfalls sicher auflösbar sein — stabil oder als Alpha-Fallback und serverfähig, ohne dass Spieler den Mod benötigen. Bereits vorhandene Hauptmods werden nur angerechnet, wenn sie katalogverwaltet sind, die tatsächliche Datei zur gespeicherten Prüfsumme passt und exakt dem ausgewählten stabilen bzw. Alpha-Fallback-Release entsprechen. Nicht sicher verifizierbare vorhandene Mods führen vor jeder Änderung zum Abbruch. Vorhandene Dateien werden nie überschrieben; bei einem Downloadfehler räumt MCSC die im Paket bereits installierten Dateien zurück.

Das Paket startet den Server nach der Installation nicht automatisch; danach kannst du `mcsc start eriks-server` ausführen. Chunky wird nur installiert — eine Welt wird nicht automatisch vorab generiert. Das Paket verspricht keinen festen Leistungs- oder RAM-Gewinn; den Effekt solltest du auf dem jeweiligen Mod-/Weltstand prüfen.

Ein erzwungenes Server-Ressourcenpaket lässt sich bei gestopptem Server mit einer direkten HTTPS-Datei-URL und dem dazugehörigen SHA-1-Hash setzen:

```bash
mcsc resource-pack set zuhause --url "https://example.org/pack.zip" --sha1 SHA1_HIER_EINSETZEN --required
```

`--required` veranlasst Minecraft, Spieler, die das Pack ablehnen, vom Server zu trennen; mit `--optional` bleibt es freiwillig. MCSC speichert nur URL, SHA-1 und Pflichtstatus in `server.properties`; die Datei wird nicht auf den Server gespiegelt. Die URL muss daher direkt auf die ZIP-Datei zeigen. MCSC prüft HTTPS und die SHA-1-Schreibweise, lädt das Pack aber nicht herunter; verwende deshalb den Hash, der vom gleichen Datei-Release veröffentlicht wurde.

## Geyser-Fabric für Minecraft 26.3

`mcsc geyser install <server>` ist für reine Fabric-Profile auf der neuesten stabilen Minecraft-Version freigeschaltet. Die Installation holt Geyser-Fabric und die dazugehörige Fabric API von Modrinth, prüft die veröffentlichten SHA-512-Prüfsummen und legt beide Dateien in `mods/`. Der aktuelle kompatible Geyser-Fabric-Build ist als Beta markiert. Interaktiv fragt das Programm vor dem Beta-Einsatz und vor der Dateiinstallation; nichtinteraktiv müssen `--allow-beta --yes` gesetzt werden. Fabric API bleibt auf dem neuesten passenden stabilen Release. Arclight und Bukkit-/Spigot-Plugins sind bei dieser reinen Fabric-Auswahl nicht enthalten.

Beispiel für einen neuen Crossplay-Server:

```bash
mcsc create crossplay --type fabric --version 26.3
mcsc geyser install crossplay --allow-beta
mcsc start crossplay
# EULA ausdrücklich bestätigen; Geyser erzeugt dabei seine Erstkonfiguration.
mcsc stop crossplay
mcsc geyser configure crossplay
mcsc start crossplay
```

`mcsc geyser configure` muss bei gestopptem Server laufen und setzt in `config/Geyser-Fabric/config.yml` den Profilport sowie `transport: nethernet`. Wenn du später den Profilport änderst, führe den Befehl vor dem nächsten Start erneut aus. Für den Standardport 19132 müssen Router und Firewall bei Verbindungen von außerhalb manuell sowohl **19132/TCP als auch 19132/UDP** freigeben/weiterleiten; das Programm ändert keine Netzwerkregeln. Der Bedrock-Port darf nicht mit dem Java-TCP-Port oder dem Voicechat-UDP-Port kollidieren. Geyser-Fabric funktioniert nur mit serverseitigen Mods; Mods, die auch auf dem Bedrock-/Java-Client installiert werden müssten, sind damit nicht abgedeckt. Floodgate für Bedrock-Spieler ohne Java-Konto wird nicht automatisch installiert. Siehe die offizielle [Geyser-Anleitung](https://geysermc.org/wiki/geyser/setup/) und [Versionsübersicht](https://geysermc.org/wiki/geyser/supported-versions/).

## Tests

```bash
python -m unittest discover -s tests -v
```

## Geplante Ausbaustufen

1. Vanilla-Grundlage, Profile, Ports, Java-Verwaltung und systemd (Umsetzung begonnen; Live-Serverbetrieb noch nicht verifiziert)
2. Live-Smoke-Tests für Vanilla, Fabric, Forge, NeoForge und Arclight
3. Mod-/Plugin-/Datapack-Katalog über Modrinth und CurseForge (Adapter unit-getestet; Live-API-/Download-Smoke-Test offen)
4. RCON-/Inventar-Kompatibilität für weitere Servertypen und Versionen, Backup-Wiederherstellung sowie Live-Serverprüfung
5. Linux-x64-/ARM64-Release-Pakete und Distributionstests; später Windows/macOS

Projektplanung und Arbeitspakete sind in der Notion-Projektzentrale und im Linear-Projekt dokumentiert.
