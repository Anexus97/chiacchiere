# Chiacchiere

Applicazione web di messaggistica privata, pronta per Docker. Un solo `docker compose` avvia l'applicazione e il suo database.

- Registrazione e login con email (non verificata, serve solo come identificativo)
- Chat in tempo reale tra utenti che hanno accettato l'amicizia, e gruppi fino a 50 persone
- **Cifratura end-to-end**: messaggi, file e nomi dei gruppi sono leggibili solo da chi fa parte della chat
- Rubrica degli amici separata dalle chat, con ricerca per nickname
- Conferme di lettura, disattivabili da ogni utente
- Modifica ed eliminazione dei messaggi inviati, eliminazione delle chat solo per sé o per tutti
- Invio e salvataggio di immagini, video e audio, anche incollati o trascinati nella chat
- Esportazione e importazione delle chat, singole o tutte insieme
- Impostazioni personali: nickname, dimensione del testo, sfondo delle chat
- Spazio occupato, con i file multimediali inviati e ricevuti separati dal testo
- Blocco dell'utente per 1 ora dopo 3 login falliti dallo stesso IP
- Eliminazione del proprio account
- Cambio della propria password
- App installabile su telefono e computer (PWA), con notifiche push
- Pannello di amministrazione separato dalle chat, per gestire utenti, ruoli e registrazioni

## Avvio rapido

Serve Docker con il plugin Compose (versione 2). L'immagine è già pronta su `ghcr.io`, per Intel/AMD e ARM: sul server bastano due file, senza codice né Dockerfile.

1. **Crea un token di sola lettura.** L'immagine è privata. Su GitHub apri *Settings → Developer settings → Personal access tokens → Tokens (classic)* e crea un token con il solo permesso `read:packages`.
2. **Accedi al registro** (la password richiesta è il token):

   ```bash
   docker login ghcr.io -u Anexus97
   ```
3. **Copia in una cartella** `docker-compose.yml` e `.env.example`, rinominando il secondo in `.env`. Compila i tre valori obbligatori: `DB_PASSWORD`, `ADMIN_EMAIL` e `ADMIN_PASSWORD`.
4. **Avvia:**

   ```bash
   docker compose up -d --wait
   ```

L'app risponde in HTTP sulla porta 8080, ma **per usarla serve HTTPS**: i browser permettono la crittografia solo sulle pagine sicure (o su `localhost`). Configura quindi il [reverse proxy](#reverse-proxy-https) e apri l'indirizzo `https://`. Entra con l'email e la password dell'amministratore: si apre il [pannello di amministrazione](#pannello-di-amministrazione).

### Con Arcane

1. Nella sezione dei registri aggiungi `ghcr.io`, con utente `Anexus97` e il token come password.
2. Crea il progetto incollando il contenuto di `docker-compose.yml` e del tuo `.env`.
3. Esegui il deploy.

### Pubblicazione su Docker Hub

La stessa immagine può essere pubblicata anche su Docker Hub, dopo i test, a ogni push su `main`. Per attivarla:

1. Su Docker Hub crea il repository `chiacchiere` e un *Personal access token* con permesso *Read & Write*.
2. Su GitHub, in *Settings → Secrets and variables → Actions*, aggiungi la **variabile** `DOCKERHUB_USERNAME` con il nome utente e il **secret** `DOCKERHUB_TOKEN` con il token.

Se il repository Docker Hub è pubblico, chiunque può scaricare l'immagine senza login e leggere il codice che contiene. Per usarla imposta `APP_IMAGE=tuoutente/chiacchiere` nel file `.env`: il token GitHub non serve più.

### Costruire l'immagine dal codice

In alternativa al registro, dalla cartella del repository:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build --wait
```

## Aggiornare da una versione senza cifratura

1. Verifica che l'app si apra già in **HTTPS**: in HTTP non è più utilizzabile.
2. Fai un [backup](#backup). L'aggiornamento del database è automatico ma **non reversibile**: per tornare indietro serve il backup.
3. Aggiorna e avvia. Ogni utente dovrà rientrare con la solita password e salvare il proprio codice di recupero.

I vecchi messaggi restano visibili con l'etichetta "Non cifrato". Ogni utente cifra i propri automaticamente aprendo le chat, appena anche l'altra persona ha effettuato l'accesso; il testo in chiaro viene poi cancellato dal database. Restano in chiaro i messaggi di chi non rientra e quelli contenuti nei backup precedenti, che conviene eliminare.

## Configurazione

Tutti i valori stanno nel file `.env`, che Git ignora: non va mai pubblicato.

| Variabile | Predefinito | Significato |
|---|---|---|
| `DB_PASSWORD` | obbligatoria | Password del database. Usa solo lettere e numeri, per esempio con `openssl rand -hex 24` |
| `ADMIN_EMAIL` | obbligatoria | Email del primo amministratore |
| `ADMIN_PASSWORD` | obbligatoria | Password del primo amministratore, minimo 8 caratteri |
| `APP_IMAGE` | `ghcr.io/anexus97/chiacchiere` | Immagine da usare, per esempio `tuoutente/chiacchiere` per Docker Hub |
| `APP_VERSION` | `latest` | Versione dell'immagine, per esempio `sha-1a2b3c4` |
| `APP_PORT` | `8080` | Porta HTTP pubblicata |
| `APP_BIND` | `0.0.0.0` | Indirizzo su cui pubblicare la porta |
| `TRUST_PROXY` | `1` | Numero di reverse proxy davanti all'app, `0` se non ce ne sono |
| `MAX_UPLOAD_MB` | `25` | Dimensione massima di ogni file |
| `MAX_STORAGE_MB` | `1000` | Spazio massimo per ogni utente: file inviati e chat importate |

Dopo una modifica esegui `docker compose up -d`. Due eccezioni:

- `ADMIN_EMAIL` e `ADMIN_PASSWORD` valgono solo al primo avvio, quando non esiste ancora un amministratore.
- `DB_PASSWORD` viene fissata alla creazione del database: cambiarla solo in `.env` impedisce all'app di collegarsi.

## Architettura

| Servizio | Contenuto | Porta esposta |
|---|---|---|
| `app` | Node.js 24, pagine web e API | HTTP, `8080` |
| `db` | PostgreSQL 17 | nessuna |

I due servizi fanno parte dello stesso `docker-compose.yml` e comunicano tramite la rete predefinita di Compose, senza reti dichiarate a parte. I dati stanno in due volumi: `db` per il database e `media` per i file inviati.

## Reverse proxy HTTPS

L'app parla solo HTTP: il certificato lo gestisce il tuo reverse proxy, che deve inoltrare a `http://INDIRIZZO-DEL-SERVER:8080`. Il proxy deve:

1. inviare `X-Forwarded-For`, altrimenti tutti gli utenti sembrano avere lo stesso IP;
2. inviare `X-Forwarded-Proto`, così il cookie di accesso viene marcato come sicuro;
3. accettare file di almeno `MAX_STORAGE_MB` + 100 MB, necessari per importare le chat (per le sole foto basta `MAX_UPLOAD_MB`);
4. non chiudere le connessioni inattive prima di 30 secondi, per i messaggi in tempo reale.

Esempio per nginx:

```nginx
location / {
    proxy_pass http://INDIRIZZO-DEL-SERVER:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 1h;
    client_max_body_size 1100m;
}
```

> **Importante:** la porta HTTP deve essere raggiungibile solo dal reverse proxy. Chi vi accede direttamente può falsificare il proprio IP e viaggia senza cifratura. Limitala con il firewall o con `APP_BIND`. Le porte pubblicate da Docker possono scavalcare le regole di `ufw`.

## Installare l'app sul telefono

Serve l'indirizzo HTTPS. Chiacchiere si apre poi a tutto schermo, con la sua icona.

- **Android, Chrome ed Edge:** *Impostazioni → Installa l'app*, oppure la voce *Installa app* nel menu del browser.
- **iPhone e iPad:** *Condividi → Aggiungi alla schermata Home*. Al primo avvio bisogna accedere di nuovo.

Senza connessione compare solo un avviso: messaggi e codice dell'app non vengono conservati per l'uso offline.

## Notifiche push

Ogni utente le attiva da *Impostazioni → Notifiche*, su ciascun dispositivo. Su iPhone e iPad (iOS 16.4 o successivo) bisogna prima aggiungere l'app alla schermata Home e aprirla da lì.

- L'avviso dice solo quanti messaggi ci sono da leggere: mai il mittente o il testo.
- Parte dopo 2 secondi, e solo se nel frattempo il messaggio non è stato letto.
- Uscendo dall'account le notifiche si fermano; riprendono al nuovo accesso.
- Non c'è nulla da configurare: le chiavi si creano al primo avvio e stanno nel database, quindi anche nei backup.

**Che cosa passa all'esterno:** gli avvisi arrivano ai dispositivi tramite il servizio del browser (Google, Apple, Mozilla o Microsoft), che riceve un segnale vuoto. Può quindi sapere quando un dispositivo viene avvisato e da quale sito, ma non da chi né che cosa c'è scritto. Il server deve poter uscire su internet in HTTPS (porta 443).

## Pannello di amministrazione

Si trova all'indirizzo `/admin`, ha un menu proprio e si apre da solo quando un amministratore accede. Dalle chat si raggiunge dalle Impostazioni.

- **Riepilogo:** utenti, collegati in questo momento, messaggi, spazio occupato e disco libero. Qui si aprono o chiudono le registrazioni: se sono chiuse, solo gli amministratori creano nuovi account.
- **Utenti:** ricerca, creazione, sblocco, password temporanea, disconnessione da tutti i dispositivi, ruolo di amministratore ed eliminazione.
- **Il mio account:** cambio della propria password.

L'amministratore non può leggere le chat degli altri. Nessuno può togliere il ruolo a sé stesso, quindi resta sempre almeno un amministratore.

## Regole di funzionamento

**Blocco del login.** Tre password errate per lo stesso utente, dallo stesso IP e nell'arco di un'ora, bloccano quell'utente per un'ora da qualsiasi IP, anche con la password corretta. Un login riuscito azzera il conteggio di quell'IP. Le sessioni già aperte restano attive. Di conseguenza, chi conosce l'email di un utente può bloccarne l'accesso di proposito: l'amministratore può sbloccarlo subito.

**Limiti contro gli abusi.** Per IP: 30 login ogni 5 minuti e 20 registrazioni all'ora. Per utente: 120 messaggi al minuto, 60 richieste di amicizia all'ora, 10 verifiche della password ogni 15 minuti, 30 esportazioni e 20 importazioni all'ora, 2 caricamenti simultanei. Gli indirizzi IPv6 della stessa rete /64 contano come uno solo. I contatori si azzerano al riavvio dell'app.

**Rubrica e amicizie.** Gli amici stanno nella **Rubrica**, separati dalle chat: si può essere amici senza avere una chat e viceversa eliminare una chat restando amici. Per trovare qualcuno bastano le prime lettere del nickname (`@te` trova tutti quelli che iniziano per "te", al massimo 20 alla volta), oppure la sua email completa, che nei risultati non compare mai. Chi toglie *Fammi trovare nelle ricerche* dalle Impostazioni si trova solo con il nickname o l'email completi. Con **Scrivi** si apre la conversazione. Rimuovendo un amico la chat a due non è più visibile a nessuno dei due, ma torna se l'amicizia viene ristabilita. I gruppi in comune restano.

**Nickname.** È unico: maiuscole, spazi ripetuti e varianti grafiche dello stesso carattere non bastano a crearne un altro. Lettere simili di alfabeti diversi sono invece considerate diverse: per essere certi di una persona si confronta il codice di sicurezza.

**Conferme di lettura.** I propri messaggi mostrano "Inviato" o "Letto"; nei gruppi, quante persone hanno letto. Chi toglie *Fai sapere quando ho letto i messaggi* appare agli altri sempre come "Inviato". Il server conserva comunque l'ultimo messaggio aperto, perché serve a contare i non letti, ma non lo comunica a nessuno. Riattivando l'opzione, le letture passate diventano visibili solo quando si legge un nuovo messaggio nella stessa chat.

**Eliminazione di una chat.** Dal tasto destro sulla chat, o da **Info**, si può scegliere:

- *Solo per me*: spariscono i messaggi e le chiavi di chi elimina; se si riprende a scrivere, per lui si riparte da zero. Gli altri conservano tutto. Il server cancella definitivamente i messaggi quando nessuno può più vederli; fino ad allora i file inviati contano nello spazio di chi li ha mandati. In un gruppo si resta membri.
- *Per tutti*: messaggi, file e chiavi vengono cancellati subito per ogni partecipante. Nelle chat a due può farlo ciascuno dei due; in un gruppo solo un amministratore, e il gruppo sparisce.

**Modifica ed eliminazione dei messaggi.** Con il tasto destro su un messaggio, o con il pulsante ⋯, si può modificare un proprio testo, eliminare un proprio messaggio, copiare il testo o scaricare foto, video e audio. Un messaggio modificato mostra l'etichetta "modificato" e resta leggibile dalle stesse persone di prima; la versione precedente non viene conservata. L'eliminazione vale per tutti e cancella anche il file dal server, ma non le copie già scaricate, esportate o importate dagli altri.

**Gruppi.** Chiunque può crearne uno con i propri amici e ne diventa amministratore. Gli amministratori aggiungono i propri amici, rimuovono membri e cambiano il nome. Chi entra non vede i messaggi precedenti; chi esce o viene rimosso non può leggere quelli successivi. Se esce l'ultimo amministratore, il ruolo passa al membro più anziano.

**Eliminazione.** È definitiva, sia dalle Impostazioni (solo il proprio account, con la password) sia da parte dell'amministratore. Vengono cancellati profilo, chiavi, sessioni, amicizie, chat a due (anche per l'altra persona), messaggi nei gruppi e tutti i file. Email e nickname tornano liberi: chi si registra di nuovo parte da zero. Chi vuole conservare le chat deve esportarle **prima**. Non sono raggiungibili dalla cancellazione i backup del server, i file ZIP già esportati e le copie che altri membri di un gruppo hanno importato per sé. L'ultimo amministratore dell'app non può essere eliminato.

**File.** Formati accettati: JPEG, PNG, GIF, WebP, MP4, MOV, WebM, MP3, M4A, OGG, WAV. Il formato viene riconosciuto dal contenuto, non dall'estensione. I file sono inviati come sono, quindi una foto può contenere la posizione in cui è stata scattata.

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

## Struttura del progetto

```
docker-compose.yml   servizi app e db, con l'immagine di ghcr.io
docker-compose.build.yml   variante che costruisce l'immagine dal codice
Dockerfile           immagine dell'applicazione
src/                 server: API, database, smistamento dei dati cifrati
public/              pagine web, stile, crittografia e script
test/                test automatici
.github/workflows/   collaudo con Docker a ogni push
```

## Test

A ogni push su `main` GitHub Actions avvia i container e prova l'applicazione, il backup e il ripristino. Solo se tutto passa pubblica la nuova immagine. Per eseguire i test a mano serve Node.js 22 o successivo, e un'istanza **di prova**, perché creano utenti fittizi:

```bash
BASE_URL=http://localhost:8080 ADMIN_EMAIL=... ADMIN_PASSWORD=... npm test
```
