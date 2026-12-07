# Studio Ops Demo

A studio management app for Pilates and counseling practices. It brings client records, class schedules, attendance, renewals, payments, and receipts into one local demo. The interface supports English and Italian. Choose a language on the sign-in page or from the navigation menu.

## Run locally

You’ll need Node.js 24 LTS and npm 10.

```sh
git clone https://github.com/lorebotta/studio-ops-demo.git
cd studio-ops-demo
npm ci
cp .env.example .env
```

On Windows, run `Copy-Item .env.example .env` in PowerShell to copy the environment file.

Set distinct passwords for `ADMIN_PASSWORD` and `STAFF_PASSWORD` in `.env`. The default usernames are `admin` and `staff`.

```sh
npm start
```

Open http://127.0.0.1:3000 and sign in. The app creates an empty SQLite database at `data/cmc.sqlite`. Use fictional client names, payments, and documents. The core app runs without API keys.

## What you can try

| Area | Workflows |
| --- | --- |
| Clients | Client records, plans, bulk actions, follow-ups, renewals, and CSV import |
| Classes | Weekly calendar, recurring classes, enrollments, and attendance |
| Payments | Price lists, manual entries, CSV preview and import, and assisted entry |
| Receipts | Upload bank transfer documents for review, or issue PDF receipts for recorded payments |
| Reporting | CSV exports, PDF revenue reports, and ZIP archives of receipts |
| Access | Admin and Staff roles. Admins manage payments, reports, and users |

The app uses Express and EJS on Node.js, Bootstrap in the browser, and SQLite through libSQL. Optional integrations include Turso, Google Calendar, Web Push, and Groq for document analysis.

## Tests

```sh
npm test
npx playwright install chromium
npm run test:assisted:browser
```

The tests use temporary databases. The Chromium test exercises assisted payment entry with a simulated document analysis service.

## Configuration

| Setting | Purpose |
| --- | --- |
| `ADMIN_USERNAME`, `STAFF_USERNAME` | Local usernames. Default to `admin` and `staff` |
| `ADMIN_PASSWORD`, `STAFF_PASSWORD` | Set the credentials for local sign-in |
| `SESSION_SECRET` | Signs the session cookie. Local development generates a new value at each start if left unset |
| `PORT` | Defaults to `3000` |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Optional remote libSQL database |
| `GROQ_API_KEY` | Enables optional document analysis. Images may be sent to Groq when enabled |
| `BANK_TRANSFER_EXPECTED_BENEFICIARY_IBAN`, `BANK_TRANSFER_EXPECTED_BENEFICIARY_NAME` | Explicit beneficiary settings for automatic payment approval |
| `PAYMENT_EXEMPT_CLIENT_IDS` | Optional list of client IDs exempt from payments |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Optional Google Calendar integration |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Optional Web Push integration |

`vercel.json` is available for anyone testing a separate Vercel deployment. Use a dedicated test database, fictional data, and new secrets for that environment.

## Project layout

- `server.js` wires together Express, authentication, and EJS.
- `routes/` contains the calendar, clients, payments, receipt, and export workflows.
- `src/` contains the data layer, business rules, integrations, and UI translations.
- `views/` and `public/` contain templates and browser assets.
- `tests/` contains automated tests and the Chromium smoke test.
- `docs/migrations/` contains historical schema changes.

## Contributing

Try a workflow locally and tell us what was hard to understand or use. We welcome issues and small pull requests for calendar usability, accessibility, onboarding, language coverage, and test coverage.

Include your operating system, Node.js version, steps to reproduce, and the behavior you expected. Keep credentials, private links, client records, and real receipts out of issues and attachments. Share security findings privately with the repository owner.

## License

[Apache License 2.0](LICENSE).
