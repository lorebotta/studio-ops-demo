# Studio Demo

Gestionale dimostrativo per studi di Pilates e counseling. Include anagrafica clienti, calendario, rinnovi, pagamenti, ricevute ed esportazioni. Usa soltanto dati fittizi.

## Avvio locale

Servono Node.js 24 LTS e npm 10. Dalla radice del progetto:

```sh
npm ci
cp .env.example .env
```

Su Windows, in PowerShell, copia il file con `Copy-Item .env.example .env`.

Imposta due password casuali e distinte in `.env` per `ADMIN_PASSWORD` e `STAFF_PASSWORD`. Gli utenti locali predefiniti sono `admin` e `staff`. Puoi lasciare vuote le impostazioni delle integrazioni esterne.

```sh
npm start
```

Apri http://127.0.0.1:3000. Il primo avvio crea un database SQLite vuoto in `data/cmc.sqlite`.

## Test

```sh
npm test
npx playwright install chromium
npm run test:assisted:browser
```

I test usano database temporanei. La prova in Chromium verifica i pagamenti assistiti con dati fittizi e un simulatore per l'analisi dei documenti.

## Come contribuire

Descrivi il comportamento atteso e quello osservato, includendo versione di Node, sistema operativo e passaggi verificabili con dati fittizi. Aree su cui contribuire sono accessibilità, test dei flussi di calendario e pagamenti, traduzione delle interfacce e documentazione per l'avvio locale.

Per segnalazioni di sicurezza, contatta il proprietario in privato. Evita di allegare database, credenziali, link di accesso, ricevute o altre informazioni personali alle segnalazioni.

## Funzionalita principali

| Area | Cosa fa |
| --- | --- |
| **Clienti** | Anagrafica completa, stato cliente, piano mensile/pacchetto, frequenza, storico rinnovi, import CSV, azioni bulk |
| **Sessioni e calendario** | Calendario settimanale, creazione lezioni, copia settimana, iscrizioni, presenze, creazione cliente rapida da sessione |
| **Pagamenti** | Registrazione con listino o importo custom, idempotenza anti-doppio submit, audit log, import CSV (legacy + preview/commit), bulk delete |
| **Rinnovi** | Modalita legacy e modalita V2 (`RENEWALS_V2_ENABLED`) con regole gap policy (`from_payment` / `from_previous_end`) |
| **Follow-up** | Lista "da chiamare" con filtri, snooze, cooldown contatto, azioni rapide "contattato + rinnovo" |
| **Ricevute upload** | Un solo link pubblico per tutti i clienti, associazione del nome tramite IA e coda di conferma manuale |
| **Quietanze PDF** | Emissione da pagamento, numerazione progressiva, visualizzazione PDF, link pubblico hash-only, rotazione link, eliminazione |
| **Export** | CSV umanizzati (clienti, sessioni, prenotazioni, pagamenti), PDF report ricavi, ZIP quietanze con PDF + riepilogo CSV |
| **Notifiche** | Web Push (VAPID), SSE realtime in-app, endpoint cron giornaliero |
| **Google Calendar** | OAuth2 + import eventi Google in sessioni, incremental sync con `syncToken` |
| **Utenti e ruoli** | Admin e Staff, con controllo accessi per area |

## Ruoli e permessi

| Area | Admin | Staff |
| --- | :---: | :---: |
| Dashboard, Clienti, Sessioni, Follow-up | Si | Si |
| Pagamenti | Si | No |
| Export | Si | No |
| Utenti | Si | No |
| Quietanze (`/quietanze`) | Si | Solo se `RECEIPTS_ALLOW_STAFF=1` |
| Admin ricevute (`/receipts/:id/file`, `DELETE /receipts/:id`, `/clients/:id/receipt-link/*`) | Si | No |
| Portale unico upload bonifici (`/invia-bonifico/:token`) | Pubblico via token condiviso | Pubblico via token condiviso |

## Stack tecnico

| Componente | Tecnologia |
| --- | --- |
| Backend | Node.js, Express 5, CommonJS |
| Frontend | EJS server-rendered, Bootstrap 5, vanilla JS |
| Database | SQLite / libSQL via `@libsql/client` (locale `file:` oppure Turso) |
| Auth | `cookie-session`, `bcryptjs` |
| Upload file | `multer` (memory storage) |
| Push | `web-push` + Service Worker |
| PDF | `pdfkit` |
| CSV | `csv-parse` |
| Calendar | `googleapis` |
| Lettura ricevute | Qwen su Groq (immagini); PDFium locale per convertire i PDF |
| Deploy | Vercel (`api/index.js`) o host Node.js tradizionale |

## Script disponibili

| Comando | Descrizione |
| --- | --- |
| `npm start` | Avvio server (`node server.js`) |
| `npm run dev` | Avvio con autoreload (`nodemon server.js`) |
| `npm test` | Test automatici e di integrazione |

Script utili non agganciati a `npm scripts`:

- `node scripts/migrate-to-turso.js` - migrazione dati SQLite -> Turso
- `node scripts/perf-benchmark.js --label=after --out=data/perf-after.json` - benchmark prestazioni

## Variabili d'ambiente

| Variabile | Default | Obbligatoria | Descrizione |
| --- | --- | :---: | --- |
| `SESSION_SECRET` | Casuale per ogni avvio locale | Prod: si | Secret cookie di sessione |
| `ADMIN_PASSWORD` | - | Prod: si | Password admin default |
| `STAFF_PASSWORD` | - | Prod: si | Password staff default |
| `ADMIN_USERNAME` | `admin` | No | Username admin default |
| `STAFF_USERNAME` | `staff` | No | Username staff default |
| `NODE_ENV` | `development` | No | Se `production` abilita controlli piu rigidi |
| `PORT` | `3000` | No | Porta HTTP locale |
| `TURSO_DATABASE_URL` | `file:data/cmc.sqlite` | Se usi Turso: si | URL libSQL/Turso |
| `TURSO_AUTH_TOKEN` | - | Se usi Turso: si | Token Turso |
| `FORCE_SCHEMA_BOOTSTRAP` | `0` | No | Se `1` forza riesecuzione bootstrap schema |
| `RENEWALS_V2_ENABLED` | `0` | No | Abilita flusso rinnovi V2 |
| `RECEIPTS_ALLOW_STAFF` | `0` | No | Se `1` staff puo accedere a `/quietanze` |
| `RECEIPT_UPLOAD_MAX_BYTES` | `5242880` | No | Max upload ricevuta (cap hard 25MB) |
| `RECEIPT_UPLOAD_ALLOWED_MIME` | `image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf` | No | MIME consentiti upload ricevute |
| `RECEIPT_UPLOAD_POLICY` | `multi` | No | `multi` oppure `single` |
| `RECEIPT_UPLOAD_GRANT_TTL_SECONDS` | `900` | No | TTL grant upload (60..3600 sec) |
| `RECEIPT_SHARED_UPLOAD_TOKEN` | generato nel DB | No | Token URL-safe opzionale (24-160 caratteri) del link unico; se omesso viene creato una sola volta e salvato in `app_bootstrap` |
| `GROQ_API_KEY` | - | Per ricevute e promozioni | Chiave Groq per il modello visivo Qwen |
| `BANK_TRANSFER_EXPECTED_BENEFICIARY_IBAN` | Vuoto | No | IBAN del beneficiario atteso per la verifica automatica |
| `BANK_TRANSFER_EXPECTED_BENEFICIARY_NAME` | Vuoto | No | Nome del beneficiario atteso per la verifica automatica |
| `BANK_TRANSFER_RENEWAL_BACKFILL_ON_INIT` | `1` | No | Se `1` applica all'avvio i rinnovi mancanti per bonifici gia collegati |
| `BANK_TRANSFER_RENEWAL_BACKFILL_LIMIT` | `1000` | No | Numero max rinnovi retroattivi applicati per avvio |
| `VAPID_PUBLIC_KEY` | - | No | Chiave pubblica push |
| `VAPID_PRIVATE_KEY` | - | No | Chiave privata push |
| `VAPID_SUBJECT` | - | No | Subject VAPID (es. `mailto:...`) |
| `CRON_SECRET` | - | Prod: si (cron) | Bearer token richiesto da `/cron/push-daily` |
| `GOOGLE_CLIENT_ID` | - | No | OAuth2 Google |
| `GOOGLE_CLIENT_SECRET` | - | No | OAuth2 Google |
| `GOOGLE_REDIRECT_URI` | - | No | Redirect URI OAuth2 (consigliata) |
| `GOOGLE_REDIRECT_URL` | - | No | Alias compatibilita redirect URI |
| `REALTIME_MONITOR` | `1` (non Vercel) | No | `0` disabilita monitor realtime server-side |
| `REALTIME_MONITOR_INTERVAL_MINUTES` | `15` | No | Intervallo monitor realtime |
| `VERCEL` | auto | No | Variabile piattaforma (non impostarla manualmente) |

## Database, bootstrap schema e dati

- Lo schema viene creato/aggiornato automaticamente all'avvio (`ensureDb` in `src/store.js`).
- In locale, senza Turso, il DB sta su `data/cmc.sqlite`.
- Se configuri Turso (`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`), viene usato libSQL remoto.
- Il bootstrap schema e versionato (`SCHEMA_BOOTSTRAP_VERSION`) e puo essere forzato con `FORCE_SCHEMA_BOOTSTRAP=1`.
- Migrazione SQL documentata anche in `docs/migrations/20260303_receipt_upload_links.sql`.

La demo parte da un database vuoto. Le migrazioni conservate in `docs/migrations/` descrivono lo schema storico e non contengono dataset.

## Configurazione Vercel per ambienti di prova

Per provare Vercel, crea un progetto e un database isolati con dati fittizi e segreti inediti.

### Prerequisiti

1. Database Turso
2. Progetto Vercel

### Variabili minime consigliate in produzione

- `NODE_ENV=production`
- `SESSION_SECRET`
- `ADMIN_PASSWORD`
- `STAFF_PASSWORD`
- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `CRON_SECRET`

Opzionali:

- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`
- `RECEIPTS_ALLOW_STAFF`, `RENEWALS_V2_ENABLED`, `RECEIPT_UPLOAD_*`

### Cron

`vercel.json` configura:

```json
{ "path": "/cron/push-daily", "schedule": "0 7 * * *" }
```

L'endpoint richiede header `Authorization: Bearer <CRON_SECRET>`.

### Limiti realtime su Vercel

- SSE monitor server-side continuo non e affidabile in ambiente serverless.
- Web Push continua a funzionare.
- SSE in-app e disponibile soprattutto in ambienti long-running (server Node a esecuzione continua).

## Flussi operativi principali

### Upload ricevute cliente

- Link unico pubblico: `/invia-bonifico/:token`, copiabile dalla pagina **Bonifici**.
- Lo stesso link viene inviato a tutti i clienti; i token storici `/r/:token` e `/ricevuta/:token` restano validi soltanto per retrocompatibilita.
- Dopo l'upload, la pipeline PDF/immagini gia esistente legge anche il nome del pagatore e lo confronta con l'anagrafica:
  - un candidato unico, con nome e confidenza forti, viene associato automaticamente;
  - nome assente, ambiguo o con confidenza bassa resta in `receipt_shared_submissions` e compare nella coda **Bonifici da associare manualmente**;
  - il nome inserito dal cliente tramite la casella **Il nome del cliente NON e presente nel documento** e sempre soggetto a conferma admin.
- La conferma admin promuove il file nella normale `payment_receipts`, quindi riusa analisi, validazioni, controllo duplicati, creazione pagamento e rinnovi esistenti.
- Endpoint API:
  - `POST /api/receipts/upload-init`
  - `POST /api/receipts/confirm`
- Gli endpoint API e i link per-cliente restano disponibili ai client legacy; il nuovo form unico usa direttamente il POST multipart su `/invia-bonifico/:token`.
- Policy e limiti file sono configurabili tramite `RECEIPT_UPLOAD_*`.
- Per retrocompatibilita il prefisso `/r/:token` e condiviso anche con i link quietanza; i token quietanza sono solo hex a 64 caratteri.

### Analisi AI bonifici

Il server converte i PDF in immagini JPEG con PDFium e le foto HEIC/HEIF con libheif, in locale; per PDF da quattro a nove pagine accosta le pagine in ordine, in un massimo di tre immagini, mentre i PDF più lunghi richiedono una verifica. Le immagini vengono lette da Qwen su Groq (`GROQ_API_KEY`). Registra automaticamente i pagamenti solo se i campi necessari sono espliciti, coerenti e superano le verifiche di beneficiario, importo, data e duplicati; altrimenti la ricevuta resta disponibile per la verifica dello studio. Il modulo pubblico richiede la presa visione dell’informativa (`/privacy`). Il trasferimento verso Groq (USA) è coperto dalle clausole contrattuali standard del suo DPA: conviene attivare la Zero Data Retention in Groq Console → Data Controls.

Il link unico salva il file prima della conferma. Un reinvio con identico contenuto, mese, nota e opzioni riutilizza la pratica. Fino a quattro pratiche vengono analizzate contemporaneamente. Dopo un errore temporaneo la coda ritenta l’analisi per un totale di tre tentativi e rispetta il tempo di attesa indicato da Groq. Dopo un caricamento la stessa esecuzione attende i tentativi rinviati fino a circa 250 secondi (Fluid compute). Anche l’apertura della Dashboard o della pagina Bonifici riprende i tentativi scaduti, e Vercel richiama `/cron/receipt-recovery` una volta al giorno con `CRON_SECRET`: il cron cancella anche IP e browser degli invii più vecchi di 6 mesi e la copia nella casella del link unico dei documenti già registrati o scartati.

Il CRM controlla intestazione, beneficiario, importo, valuta, stato di esecuzione, data, riferimento e duplicati prima della registrazione. Provider, modello, errori tecnici e motivi della revisione sono conservati con la pratica.

### Quietanze PDF

- Emissione da pagamento: `/quietanze/issue/:paymentId`
- Elenco: `/quietanze`
- PDF singolo: `/quietanze/:receiptId/pdf`
- Link pubblico hash-only: `/r/:token` (token quietanza in formato hex)
- Rotazione link pubblico (admin): `POST /quietanze/:receiptId/public-link`
- Eliminazione quietanza (admin): `POST /quietanze/:receiptId/delete`
- Export ZIP completo: `/exports/quietanze.zip`

### Pagamenti assistiti

- `/payments/assistiti`: testo libero (un pagamento per riga), ricevute PDF/immagini oppure entrambi. La bozza non registra pagamenti finché l’admin non conferma.
- Caricamento con elenco file, rimozione, avanzamento ed errori che conservano i dati del form. Le righe oltre il limite vengono rifiutate esplicitamente.
- Le righe analizzate appaiono progressivamente; le modifiche non salvate e il focus restano preservati. La conferma multipla è disabilitata finché ci sono modifiche locali da salvare.
- “Voce listino” riconosce la tariffa dall’importo; per prezzi condivisi usa il servizio del cliente. È possibile scegliere una tariffa o “Importo personalizzato”. La scelta manuale di una tariffa aggiorna l’importo nel form; il server rifiuta importi incoerenti. Counseling e importi senza corrispondenza restano personalizzati.
- Il pagamento conserva `priceItemKey` e la descrizione del listino, quindi la pagina di modifica, la frequenza del cliente e la ripartizione dei combo ricevono i metadati corretti. La provenienza assistita resta nelle note e nell’audit.
- Le registrazioni precedenti conservano i loro snapshot; questa correzione non modifica automaticamente lo storico.
- Gli errori tecnici del riconoscimento sono visibili e riprovabili. Il riavvio conserva le righe già analizzate. Omonimi e duplicati richiedono revisione.
- `POST /payments/assistiti/:id/process` attende un lotto limitato (una ricevuta oppure fino a 20 righe di testo, con limite temporale per il lotto). Su Vercel la pagina guida le richieste; riaprire la bozza riprende il lavoro. Le analisi interrotte sono recuperabili dopo la scadenza della prenotazione di sei minuti. Sul server Node resta disponibile anche il worker locale.
- Impostare sul proprio host una durata HTTP compatibile con i timeout dei provider. I limiti di caricamento del proxy/host continuano ad applicarsi; un errore HTTP 413 viene mostrato senza cancellare i file selezionati.

Verifica browser riproducibile su un database temporaneo, senza chiamate ai provider:

```bash
npx playwright install --with-deps chromium
npm run test:assisted:browser
```

`PLAYWRIGHT_CHROMIUM_EXECUTABLE` permette di usare un Chromium già installato; `ASSISTED_BROWSER_ARTIFACTS` salva screenshot in una cartella scelta. Il test copre testo, file, scelta listino, conferma multipla, conservazione delle modifiche durante l’analisi, riavvio, annullamento, pulsanti nativi e visualizzazione mobile.

### Pagamenti + rinnovi

- Creazione protetta da idempotency token (`_idempotencyToken`)
- Import CSV:
  - legacy: `POST /payments/import`
  - a due fasi: `POST /payments/import/preview` + `POST /payments/import/commit`
- Con `RENEWALS_V2_ENABLED=1` i pagamenti rinnovabili applicano rinnovo automatico con eventuale gap policy.

## Struttura progetto

```text
.
├── api/index.js
├── server.js
├── src/
│   ├── store.js
│   ├── auth.js
│   ├── helpers.js
│   ├── middleware.js
│   ├── renewals.js
│   ├── priceList.js
│   ├── paymentServiceSplit.js
│   ├── receiptPdf.js
│   ├── bankTransferAi.js
│   ├── bankTransferExtraction.js
│   ├── bankTransferMedia.js
│   ├── zip.js
│   ├── pushService.js
│   ├── realtimeHub.js
│   └── realtimeMonitor.js
├── routes/
│   ├── auth.js
│   ├── dashboard.js
│   ├── clients.js
│   ├── sessions.js
│   ├── followups.js
│   ├── payments.js
│   ├── receipts.js
│   ├── quietanze.js
│   ├── exports.js
│   ├── push.js
│   ├── users.js
│   └── google-calendar.js
├── views/
├── public/
├── scripts/
├── tests/
├── docs/
├── vercel.json
└── README.md
```

## Troubleshooting

### 1) Login non funziona in locale

- Verifica di avere impostato almeno `ADMIN_PASSWORD` e `STAFF_PASSWORD`.
- In sviluppo, se mancano **entrambe** le password, gli utenti default non vengono creati.

### 2) Errore 503 all'avvio

- Locale: verifica permessi scrittura su `data/`.
- Vercel/Turso: verifica `TURSO_DATABASE_URL` e `TURSO_AUTH_TOKEN`.

### 3) Push non funziona

- Genera chiavi: `npx web-push generate-vapid-keys`
- Imposta `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
- iOS: installa la PWA su Home prima di attivare notifiche.

### 4) Cron giornaliero risponde 401/503

- In produzione `CRON_SECRET` e necessario.
- Invia header `Authorization: Bearer <CRON_SECRET>`.

### 5) Google Calendar non configurato

- Imposta `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`.
- `GOOGLE_REDIRECT_URL` e supportata come alias, ma `GOOGLE_REDIRECT_URI` resta la variabile consigliata.

### 6) Import CSV fallisce

- File CSV (non `.xlsx`)
- Delimitatore supportato: `,` o `;` (autodetect)
- Encoding supportati: UTF-8, Latin-1
- Limite upload import clienti/pagamenti: 2MB

### 7) Upload ricevuta fallisce

- Verifica MIME consentiti e dimensione file (`RECEIPT_UPLOAD_ALLOWED_MIME`, `RECEIPT_UPLOAD_MAX_BYTES`)
- Verifica che il link sia attivo e non disabilitato.

## Licenza

Licenza di distribuzione da definire con il titolare del codice.
