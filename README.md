# Chiacchiere

Applicazione web di messaggistica privata, pronta per Docker. Un solo `docker compose` avvia l'applicazione e il suo database.

- Registrazione e login con email (non verificata, serve solo come identificativo)
- Chat in tempo reale, visibili solo tra utenti che hanno accettato l'amicizia
- Invio di immagini, video e audio, anche incollati o trascinati nella chat
- Esportazione e importazione delle chat, singole o tutte insieme
- Impostazioni personali: nickname, dimensione del testo, sfondo delle chat
- Spazio occupato, con i file multimediali inviati e ricevuti separati dal testo
- Blocco dell'utente per 1 ora dopo 3 login falliti dallo stesso IP
- Eliminazione del proprio account
- Cambio della propria password
- Pagina amministrativa per creare, sbloccare ed eliminare utenti e reimpostarne la password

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

L'app risponde su `http://INDIRIZZO-DEL-SERVER:8080`. Entra con l'email e la password dell'amministratore: nel menu trovi la voce **Admin**.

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

## Regole di funzionamento

**Blocco del login.** Tre password errate per lo stesso utente, dallo stesso IP e nell'arco di un'ora, bloccano quell'utente per un'ora da qualsiasi IP, anche con la password corretta. Un login riuscito azzera il conteggio di quell'IP. Le sessioni già aperte restano attive. Di conseguenza, chi conosce l'email di un utente può bloccarne l'accesso di proposito: l'amministratore può sbloccarlo subito.

**Limiti contro gli abusi.** Per IP: 30 login ogni 5 minuti e 20 registrazioni all'ora. Per utente: 120 messaggi al minuto, 60 richieste di amicizia all'ora, 10 verifiche della password ogni 15 minuti, 30 esportazioni e 20 importazioni all'ora, 2 caricamenti simultanei. Gli indirizzi IPv6 della stessa rete /64 contano come uno solo. I contatori si azzerano al riavvio dell'app.

**Amicizie.** Si inviano richieste per email o nickname esatti. Rimuovendo un amico la chat sparisce per entrambi, ma torna con tutti i messaggi se l'amicizia viene ristabilita.

**Esportazione e importazione.** Ogni utente può esportare una chat (dalla conversazione) o tutte (dalle Impostazioni) in un file ZIP che contiene:

- `chiacchiere.json`, usato per l'importazione;
- `media/`, con i file inviati e ricevuti;
- `leggibili/`, con le chat in formato testo.

Lo ZIP non è cifrato. All'importazione:

- i messaggi importati sono visibili solo a chi li importa e portano l'etichetta "Importato": chi modifica il file non può quindi mettere parole in bocca agli altri nelle loro chat;
- i messaggi già presenti non vengono duplicati;
- le chat vengono abbinate agli amici attuali in base al nickname, quindi l'amicizia deve già esistere;
- il file va usato così com'è, senza ricomprimerlo;
- se qualcosa non è valido, non viene importato nulla.

Questa funzione serve ai singoli utenti e non sostituisce il backup del server.

**Eliminazione.** Un utente può eliminare solo il proprio account, confermando la password. Vengono cancellate anche tutte le sue chat e i file, pure per gli altri partecipanti. L'ultimo amministratore non può essere eliminato.

**File.** Formati accettati: JPEG, PNG, GIF, WebP, MP4, MOV, WebM, MP3, M4A, OGG, WAV. Il formato viene riconosciuto dal contenuto, non dall'estensione. I file sono conservati come inviati, quindi una foto può contenere la posizione in cui è stata scattata.

**Riservatezza.** Le password sono salvate solo come hash (scrypt). I messaggi **non** sono cifrati end-to-end: chi gestisce il server può leggerli nel database. La pagina amministrativa non li mostra.

**Password.** Ogni utente può cambiare la propria dalle Impostazioni, indicando quella attuale: gli altri dispositivi vengono disconnessi. Chi la dimentica deve rivolgersi all'amministratore, che dalla pagina Admin ne imposta una nuova: l'utente viene sbloccato e disconnesso ovunque. Conviene avere almeno due amministratori, perché nessun altro può reimpostare la password dell'unico amministratore.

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
src/                 server: API, database, sicurezza, file
public/              pagine web, stile e script
test/                test automatici
.github/workflows/   collaudo con Docker a ogni push
```

## Test

A ogni push su `main` GitHub Actions avvia i container e prova l'applicazione, il backup e il ripristino. Solo se tutto passa pubblica la nuova immagine. Per eseguire i test a mano serve Node.js 22 o successivo, e un'istanza **di prova**, perché creano utenti fittizi:

```bash
BASE_URL=http://localhost:8080 ADMIN_EMAIL=... ADMIN_PASSWORD=... npm test
```
