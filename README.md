# Chiacchiere

Chat privata con cifratura end-to-end, da tenere sul proprio computer o server. Un solo comando avvia tutto, database compreso.

**[Provala subito](#avvio-rapido)** · [Mettila online](#metterla-online) · [Problemi comuni](#problemi-comuni) · [Configurazione](#configurazione)

## Che cosa fa

- Registrazione e login con email (non verificata, serve solo come identificativo)
- Chat in tempo reale tra utenti che hanno accettato l'amicizia, e gruppi fino a 50 persone
- **Cifratura end-to-end**: messaggi, file e nomi dei gruppi sono leggibili solo da chi fa parte della chat
- Rubrica degli amici separata dalle chat, con ricerca per nickname
- Conferme di lettura, disattivabili da ogni utente
- Modifica ed eliminazione dei messaggi inviati, eliminazione delle chat solo per sé o per tutti
- Risposta a un messaggio, con citazione dell'originale
- Invio e salvataggio di immagini, video, audio e documenti (PDF, Word, Excel…), anche incollati o trascinati, con anteprima e didascalia
- Esportazione e importazione delle chat, singole o tutte insieme
- Impostazioni personali: nickname, dimensione del testo, sfondo delle chat
- Spazio occupato, con i file inviati e ricevuti separati dal testo
- Blocco dell'utente per 1 ora dopo 3 login falliti dallo stesso IP
- Eliminazione del proprio account
- Cambio della propria password
- App installabile su telefono e computer (PWA), con notifiche push
- Pannello di amministrazione separato dalle chat, per gestire utenti, ruoli e registrazioni

## Avvio rapido

Serve solo **Docker**: su Windows e Mac installa [Docker Desktop](https://www.docker.com/products/docker-desktop/) e aprilo; su Linux bastano [Docker Engine](https://docs.docker.com/engine/install/) e il plugin Compose. Funziona su processori Intel/AMD e ARM (anche Apple Silicon e Raspberry Pi a 64 bit).

**1. Scarica il progetto**

```bash
git clone https://github.com/Anexus97/chiacchiere.git
cd chiacchiere
```

Senza Git: nella pagina GitHub scegli *Code → Download ZIP*, estrai il file e apri un terminale in quella cartella.

**2. Prepara la configurazione**

```bash
cp .env.example .env
```

Apri `.env` con un editor di testo e compila le tre righe obbligatorie. Per esempio:

```ini
DB_PASSWORD=unaPasswordLunga123
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=unAltraPassword456
```

Usa solo lettere e numeri nelle password: simboli come `$` creano problemi a Docker. L'email serve solo per accedere, non deve esistere davvero.

**3. Avvia**

```bash
docker compose up -d --wait
```

La prima volta scarica le immagini e può volerci qualche minuto.

**4. Entra**

Apri **http://localhost:8080** e accedi con `ADMIN_EMAIL` e `ADMIN_PASSWORD`. Salva il codice di recupero che ti viene mostrato: si apre poi il [pannello di amministrazione](#pannello-di-amministrazione).

**5. Prova una chat**

Servono due utenti. Apri una finestra in incognito su http://localhost:8080 e scegli *Registrati*. Nell'altra finestra premi *Apri le chat*, vai in *Rubrica*, cerca il nuovo nickname e invia la richiesta di amicizia; poi accettala dalla *Rubrica* dell'altro utente e premi *Scrivi*.

Per fermare tutto: `docker compose down`. I dati restano e li ritrovi al prossimo avvio.

> L'indirizzo `localhost` funziona solo dal computer su cui gira l'app. Per usarla dal telefono o da altri computer serve HTTPS: vedi [Metterla online](#metterla-online).

## Problemi comuni

| Che cosa succede | Che cosa fare |
|---|---|
| `Cannot connect to the Docker daemon` | Docker non è avviato: apri Docker Desktop e attendi che sia pronto |
| `Imposta DB_PASSWORD nel file .env` (o un'altra variabile) | Manca il file `.env`, oppure quella riga è vuota |
| `port is already allocated` o `address already in use` | La porta 8080 è occupata: metti per esempio `APP_PORT=8090` in `.env`, riavvia e apri http://localhost:8090 |
| L'app non parte e il log dice `Amministratore iniziale non creato` | `ADMIN_EMAIL` non è valida o `ADMIN_PASSWORD` ha meno di 8 caratteri: correggi `.env` e riavvia |
| Il log dice `password authentication failed` | `DB_PASSWORD` è stata cambiata dopo il primo avvio: rimetti quella originale. Se non hai ancora dati da conservare, `docker compose down -v` **cancella tutto** e riparti da zero |
| La pagina dice "Serve una connessione sicura" | Stai aprendo un indirizzo `http://` diverso da `localhost`: i browser permettono la cifratura solo in [HTTPS](#metterla-online) |
| Ho cambiato `ADMIN_PASSWORD` in `.env` ma non funziona | Vale solo al primo avvio: la password si cambia dall'app |
| L'account è bloccato | Dopo 3 password sbagliate si aspetta un'ora, oppure lo sblocca un amministratore dal pannello. Se a essere bloccato è l'unico amministratore, vedi `ADMIN_UNLOCK` in [Come funziona nel dettaglio](#come-funziona-nel-dettaglio) |
| Le notifiche non arrivano | Sul dispositivo apri *Impostazioni → Notifiche* e premi *Invia una notifica di prova*: vedi [Se le notifiche non arrivano](#se-le-notifiche-non-arrivano) |

Per riavviare dopo una modifica: `docker compose up -d --wait`. Per leggere il log: `docker compose logs app`.

## Metterla online

Per usarla da più dispositivi servono un dominio che punta al server e un *reverse proxy*, cioè un programma che gestisce HTTPS e inoltra le richieste all'app. Se non ne hai già uno, il più semplice è [Caddy](https://caddyserver.com/docs/install), che ottiene e rinnova il certificato da solo.

**Con Caddy** sullo stesso server, il file `Caddyfile` è tutto qui:

```
chat.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

In `.env` imposta anche `APP_BIND=127.0.0.1` e riavvia, così l'app è raggiungibile solo attraverso il proxy.

**Con nginx:**

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 1h;
    client_max_body_size 1100m;
}
```

**Con altri proxy** controlla che:

1. inviino `X-Forwarded-For`, altrimenti tutti gli utenti sembrano avere lo stesso IP;
2. inviino `X-Forwarded-Proto`, così il cookie di accesso viene marcato come sicuro;
3. accettino file di almeno `MAX_STORAGE_MB` + 100 MB, necessari per importare le chat (per le sole foto basta `MAX_UPLOAD_MB`);
4. non chiudano le connessioni inattive prima di 30 secondi, per i messaggi in tempo reale.

> **Importante:** la porta 8080 deve essere raggiungibile solo dal proxy. Chi vi accede direttamente può falsificare il proprio IP e viaggia senza HTTPS. Se il proxy è su un'altra macchina, limitala con un firewall. Attenzione: le porte pubblicate da Docker possono scavalcare le regole di `ufw`.

Prima di aprirla ad altri: cambia la password dell'amministratore dall'app, decidi dal pannello se lasciare aperte le registrazioni e imposta un [backup](#backup) regolare.

## Configurazione

Tutti i valori stanno nel file `.env`, che Git ignora: non va mai pubblicato.

| Variabile | Predefinito | Significato |
|---|---|---|
| `DB_PASSWORD` | obbligatoria | Password del database. Usa solo lettere e numeri, per esempio con `openssl rand -hex 24` |
| `ADMIN_EMAIL` | obbligatoria | Email del primo amministratore |
| `ADMIN_PASSWORD` | obbligatoria | Password del primo amministratore, minimo 8 caratteri |
| `APP_IMAGE` | `ghcr.io/anexus97/chiacchiere` | Immagine da scaricare |
| `APP_VERSION` | `latest` | Versione dell'immagine, per esempio `sha-1a2b3c4` |
| `APP_PORT` | `8080` | Porta HTTP pubblicata |
| `APP_BIND` | `0.0.0.0` | Indirizzo su cui pubblicare la porta. Con `127.0.0.1` è raggiungibile solo dallo stesso computer |
| `ADMIN_UNLOCK` | `off` | Con `on`, all'avvio sblocca gli amministratori bloccati per troppe password sbagliate |
| `TRUST_PROXY` | `1` | Numero di reverse proxy davanti all'app, `0` se non ce ne sono |
| `MAX_UPLOAD_MB` | `25` | Dimensione massima di ogni file |
| `MAX_STORAGE_MB` | `1000` | Spazio massimo per ogni utente: file inviati e chat importate |

Dopo una modifica esegui `docker compose up -d --wait`. Due eccezioni:

- `ADMIN_EMAIL` e `ADMIN_PASSWORD` valgono solo al primo avvio, quando non esiste ancora un amministratore.
- `DB_PASSWORD` viene fissata alla creazione del database: cambiarla solo in `.env` impedisce all'app di collegarsi.

## Operazioni comuni

```bash
docker compose ps              # stato
docker compose logs -f app     # log dell'app
docker compose down            # ferma tutto, i dati restano
docker compose down -v         # ferma tutto e CANCELLA tutti i dati
```

### Aggiornamento

Fai prima un backup, poi:

```bash
docker compose pull
docker compose up -d --wait
```

Per tornare a una versione precedente imposta `APP_VERSION` nel file `.env` ed esegui di nuovo il secondo comando.

### Backup

Su Windows usa Git Bash o WSL: PowerShell può rovinare i file creati con `>`.

```bash
mkdir -p backup
docker compose exec -T db pg_dump -U chiacchiere -Fc chiacchiere > backup/db.dump
docker compose exec -T app tar -C /data -cf - media > backup/media.tar
```

### Ripristino

Sostituisce i dati attuali con quelli del backup.

```bash
docker compose stop app
docker compose up -d --wait db
docker compose exec -T db pg_restore -U chiacchiere -d chiacchiere --clean --if-exists < backup/db.dump
docker compose run --rm -T --no-deps app tar -C /data -xf - < backup/media.tar
docker compose up -d --wait
```

## Installare l'app sul telefono

Serve un indirizzo [HTTPS](#metterla-online). Chiacchiere si apre poi a tutto schermo, con la sua icona.

- **Android, Chrome ed Edge:** *Impostazioni → Installa l'app*, oppure la voce *Installa app* nel menu del browser.
- **iPhone e iPad:** *Condividi → Aggiungi alla schermata Home*. Al primo avvio bisogna accedere di nuovo.

Senza connessione compare solo un avviso: messaggi e codice dell'app non vengono conservati per l'uso offline.

## Notifiche push

Ogni utente le attiva da *Impostazioni → Notifiche*, su ciascun dispositivo. Su iPhone e iPad (iOS 16.4 o successivo) bisogna prima aggiungere l'app alla schermata Home e aprirla da lì.

- Arrivano per i nuovi messaggi e per le richieste di amicizia.
- Ogni messaggio ha la sua notifica, con chi scrive, l'inizio del testo e un simbolo per foto, video, audio o documento. Nei gruppi compaiono sia il gruppo sia chi scrive. Se se ne accumulano più di 5, i più vecchi sono riassunti in una sola.
- L'avviso parte in meno di un secondo, e solo se nel frattempo il messaggio o la richiesta non sono già stati visti. Quando si legge una chat, le sue notifiche spariscono.
- Se il servizio di notifiche del browser non è disponibile, gli avvisi arrivano comunque finché l'app è aperta, anche in un'altra scheda.
- L'anteprima può comparire anche a schermo bloccato: per nasconderla si usano le impostazioni di notifica del telefono o del computer.
- La prima attivazione su un browser può richiedere fino a un minuto: dipende dal suo servizio di notifiche.
- Uscendo dall'account le notifiche si fermano; riprendono al nuovo accesso.
- Non c'è nulla da configurare: le chiavi si creano al primo avvio e stanno nel database, quindi anche nei backup.

**Che cosa passa all'esterno:** gli avvisi arrivano ai dispositivi tramite il servizio del browser (Google, Apple, Mozilla o Microsoft), che riceve un segnale vuoto. Il dispositivo chiede poi al server i messaggi, ancora cifrati, e li decifra da solo: né quel servizio né il server ne vedono il contenuto. Il servizio può quindi sapere quando un dispositivo viene avvisato e da quale sito, ma non da chi né che cosa c'è scritto. Il server deve poter uscire su internet in HTTPS (porta 443).

### Se le notifiche non arrivano

Sul dispositivo interessato apri *Impostazioni → Notifiche* e premi **Invia una notifica di prova**.

- **Il pulsante non c'è:** le notifiche non sono attive su quel dispositivo. Premi *Attiva le notifiche*; su iPhone e iPad l'app va aperta dalla schermata Home.
- **"Le notifiche arrivano solo mentre Chiacchiere è aperta":** il servizio push non funziona su quel browser o dal server; il motivo è scritto subito dopo.
- **Il permesso risulta bloccato:** clicca l'icona a sinistra dell'indirizzo, consenti le notifiche e ricarica. In incognito non sono disponibili.
- **Compare "non raggiungibile":** il server non riesce a uscire su internet. Controlla firewall e DNS del server.
- **Compare "ha risposto" con un numero:** il servizio di notifiche ha rifiutato l'invio e il messaggio ne dice il motivo.
- **La prova risulta arrivata ma non si vede nulla:** le nasconde il dispositivo. Controlla i permessi di notifica dell'app, "Non disturbare" e, su Android, il risparmio energetico.
- **La prova arriva, i messaggi no:** probabilmente la chat è aperta in primo piano su un altro dispositivo con lo stesso account, che li segna subito come letti.

## Pannello di amministrazione

Si trova all'indirizzo `/admin`, ha un menu proprio e si apre da solo quando un amministratore accede. Dalle chat si raggiunge dalle Impostazioni.

- **Riepilogo:** utenti, collegati in questo momento, messaggi, spazio occupato e disco libero. Qui si aprono o chiudono le registrazioni: se sono chiuse, solo gli amministratori creano nuovi account.
- **Utenti:** ricerca, creazione, sblocco, password temporanea, disconnessione da tutti i dispositivi, ruolo di amministratore ed eliminazione.
- **Il mio account:** cambio della propria password.

L'amministratore non può leggere le chat degli altri. Nessuno può togliere il ruolo a sé stesso, quindi resta sempre almeno un amministratore.

## Come funziona nel dettaglio

**Blocco del login.** Tre password errate per lo stesso utente, dallo stesso IP e nell'arco di un'ora, bloccano quell'utente per un'ora da qualsiasi IP, anche con la password corretta. Un login riuscito azzera il conteggio di quell'IP. Le sessioni già aperte restano attive. Di conseguenza, chi conosce l'email di un utente può bloccarne l'accesso di proposito: l'amministratore può sbloccarlo subito.

**Amministratore bloccato.** Vale la stessa regola. Per rientrare senza aspettare, nel file `.env` metti `ADMIN_UNLOCK=on` ed esegui `docker compose up -d` (un semplice riavvio non rilegge il file). All'avvio l'app sblocca tutti gli amministratori, senza cambiare password né messaggi. Dopo l'accesso rimetti `off`: se resta `on` il blocco funziona ancora, ma viene tolto a ogni riavvio.

**Limiti contro gli abusi.** Per IP: 30 login ogni 5 minuti e 20 registrazioni all'ora. Per utente: 120 messaggi al minuto, 60 richieste di amicizia all'ora, 10 verifiche della password ogni 15 minuti, 30 esportazioni e 20 importazioni all'ora, 2 caricamenti simultanei. Gli indirizzi IPv6 della stessa rete /64 contano come uno solo. I contatori si azzerano al riavvio dell'app.

**Rubrica e amicizie.** Gli amici stanno nella **Rubrica**, separati dalle chat: si può essere amici senza avere una chat e viceversa eliminare una chat restando amici. Per trovare qualcuno bastano le prime lettere del nickname (`@te` trova tutti quelli che iniziano per "te", al massimo 20 alla volta), oppure la sua email completa, che nei risultati non compare mai. Chi toglie *Fammi trovare nelle ricerche* dalle Impostazioni si trova solo con il nickname o l'email completi. Con **Scrivi** si apre la conversazione. Rimuovendo un amico la chat a due non è più visibile a nessuno dei due, ma torna se l'amicizia viene ristabilita. I gruppi in comune restano.

**Nickname.** È unico: maiuscole, spazi ripetuti e varianti grafiche dello stesso carattere non bastano a crearne un altro. Lettere simili di alfabeti diversi sono invece considerate diverse: per essere certi di una persona si confronta il codice di sicurezza.

**Conferme di lettura.** I propri messaggi mostrano "Inviato" o "Letto"; nei gruppi, quante persone hanno letto. Chi toglie *Fai sapere quando ho letto i messaggi* appare agli altri sempre come "Inviato". Il server conserva comunque l'ultimo messaggio aperto, perché serve a contare i non letti, ma non lo comunica a nessuno. Riattivando l'opzione, le letture passate diventano visibili solo quando si legge un nuovo messaggio nella stessa chat.

**Eliminazione di una chat.** Dal tasto destro sulla chat, o da **Info**, si può scegliere:

- *Solo per me*: spariscono i messaggi e le chiavi di chi elimina; se si riprende a scrivere, per lui si riparte da zero. Gli altri conservano tutto. Il server cancella definitivamente i messaggi quando nessuno può più vederli; fino ad allora i file inviati contano nello spazio di chi li ha mandati. In un gruppo si resta membri.
- *Per tutti*: messaggi, file e chiavi vengono cancellati subito per ogni partecipante. Nelle chat a due può farlo ciascuno dei due; in un gruppo solo un amministratore, e il gruppo sparisce.

**Modifica ed eliminazione dei messaggi.** Con il tasto destro su un messaggio, o con il pulsante ⋯, si può modificare un proprio testo, eliminare un proprio messaggio, copiare il testo o scaricare foto, video e audio. Un messaggio modificato mostra l'etichetta "modificato" e resta leggibile dalle stesse persone di prima; la versione precedente non viene conservata. L'eliminazione vale per tutti e cancella anche il file dal server, ma non le copie già scaricate, esportate o importate dagli altri.

**Risposte.** Dal menu di un messaggio si sceglie *Rispondi*. La citazione mostra sempre la versione attuale dell'originale; se è stato eliminato, o se chi legge è entrato nel gruppo dopo, compare "Messaggio non disponibile". Il server non sa quale messaggio ne cita un altro, anche se può intuirlo quando un dispositivo chiede l'originale.

**Gruppi.** Chiunque può crearne uno con i propri amici e ne diventa amministratore. Gli amministratori aggiungono i propri amici, rimuovono membri e cambiano il nome. Chi entra non vede i messaggi precedenti; chi esce o viene rimosso non può leggere quelli successivi. Se esce l'ultimo amministratore, il ruolo passa al membro più anziano.

**Eliminazione.** È definitiva, sia dalle Impostazioni (solo il proprio account, con la password) sia da parte dell'amministratore. Vengono cancellati profilo, chiavi, sessioni, amicizie, chat a due (anche per l'altra persona), messaggi nei gruppi e tutti i file. Email e nickname tornano liberi: chi si registra di nuovo parte da zero. Chi vuole conservare le chat deve esportarle **prima**. Non sono raggiungibili dalla cancellazione i backup del server, i file ZIP già esportati e le copie che altri membri di un gruppo hanno importato per sé. L'ultimo amministratore dell'app non può essere eliminato.

**File.** Formati accettati: foto (JPEG, PNG, GIF, WebP), video (MP4, MOV, WebM), audio (MP3, M4A, OGG, WAV) e documenti (PDF, Word, Excel, PowerPoint, OpenDocument, RTF, TXT, CSV; non quelli con macro come DOCM). Il formato viene riconosciuto dal contenuto; l'estensione conta solo per distinguere documenti con la stessa struttura, come Word ed Excel. I documenti si possono solo scaricare, non aprire dentro l'app, e non vengono controllati da un antivirus: apri solo quelli di persone fidate. I file sono inviati come sono, quindi una foto può contenere la posizione in cui è stata scattata.

**Esportazione e importazione.** Si può esportare una chat (da **Info**) o tutte (dalle Impostazioni) in un file ZIP con `chiacchiere.json`, usato per l'importazione, `media/` con i file e `leggibili/` con le chat in formato testo. **Lo ZIP non è cifrato.** I messaggi importati sono visibili solo a chi li importa, con l'etichetta "Importato", e non vengono duplicati. Le chat vengono abbinate per nickname o nome del gruppo e devono già esistere. Il file va usato senza ricomprimerlo. Se l'importazione si interrompe basta ripeterla.

**Password.** Ogni utente può cambiarla dalle Impostazioni: gli altri dispositivi vengono disconnessi. Chi la dimentica riceve dall'amministratore una password temporanea e al primo accesso ne sceglie una nuova. Per rileggere i messaggi precedenti deve inserire il **codice di recupero**; senza, li perde. Conviene avere almeno due amministratori.

## Cifratura end-to-end

Tutto avviene nel browser con WebCrypto:

- ogni utente ha una coppia di chiavi (ECDH P-256). Quella privata è salvata sul server solo dopo essere stata cifrata con la password e, in una seconda copia, con il codice di recupero;
- la password non viene inviata al server, che riceve solo un valore derivato (PBKDF2, 600.000 iterazioni);
- ogni chat ha una chiave casuale (AES-256-GCM), cifrata separatamente per ogni membro e sostituita quando qualcuno entra, esce o reimposta le chiavi;
- ogni file ha una chiave propria, contenuta nel messaggio cifrato.

**Che cosa vede chi gestisce il server:** email, nickname, amicizie, membri dei gruppi, orari, ultimo accesso, chi scrive a chi, numero e dimensione di messaggi e file. Non vede testi, file, nomi dei file e dei gruppi.

**Limiti da conoscere:**

- il codice dell'app arriva dal server: chi ne prende il controllo potrebbe distribuire una versione modificata che legge i messaggi. È un limite di tutte le app web cifrate;
- per escludere che il server abbia sostituito le chiavi, si confronta il **codice di sicurezza** in **Info**. Se cambia, l'app avvisa;
- una password debole può essere indovinata da chi ottiene una copia del database;
- chi ruba la chiave privata di un utente può leggere anche i suoi messaggi passati (non c'è *forward secrecy*, a differenza di Signal);
- la password scritta in `ADMIN_PASSWORD` è nota a chi gestisce il server: cambiala dalle Impostazioni dopo il primo accesso;
- il codice non è stato verificato da esperti indipendenti.

## Per chi sviluppa

L'app è composta da due container: `app` (Node.js 24, pagine web e API, porta 8080) e `db` (PostgreSQL 17, senza porte esposte). I dati stanno in due volumi: `db` per il database e `media` per i file inviati.

```
docker-compose.yml         servizi app e db, con l'immagine già pronta
docker-compose.build.yml   variante che costruisce l'immagine dal codice
Dockerfile                 immagine dell'applicazione
src/                       server: API, database, smistamento dei dati cifrati
public/                    pagine web, stile, crittografia e script
test/                      test automatici
.github/workflows/         collaudo con Docker a ogni push
```

**Costruire l'immagine dal codice**, per provare le proprie modifiche:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build --wait
```

**Test.** Servono Node.js 22 o successivo e un'istanza **di prova**, perché creano utenti fittizi:

```bash
BASE_URL=http://localhost:8080 ADMIN_EMAIL=... ADMIN_PASSWORD=... npm test
```

A ogni push su `main` GitHub Actions prova l'applicazione, il backup e il ripristino, e pubblica l'immagine solo se tutto passa.

**Pubblicare una propria versione.** In un fork sostituisci il nome dell'immagine `ghcr.io/...` in `.github/workflows/docker.yml`, `docker-compose.yml` e `.env.example`. Per pubblicare anche su Docker Hub aggiungi, in *Settings → Secrets and variables → Actions*, la variabile `DOCKERHUB_USERNAME` e il secret `DOCKERHUB_TOKEN`.

## Licenza

[MIT](LICENSE): puoi usare, modificare e ridistribuire il progetto liberamente, mantenendo la nota di copyright. È fornito senza garanzie.
