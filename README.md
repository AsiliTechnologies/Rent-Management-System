# Rent System

A property ledger for landlords and small letting teams. Rent System keeps properties, units, tenants, leases, a simple rent ledger, rent reports, printable receipts, expenses, maintenance and reports in one place.

It runs as a single Node.js app with a MySQL database. It is made for **Hostinger Cloud Startup** (Node.js + MySQL), and it also runs locally.

---

## What it does

- **Portfolio:** properties with their units, tenants and leases. Add, edit and remove units from the property page. Unit status changes automatically when a lease starts or ends.
- **Rent ledger:** monthly rent for each room, lump-sum payments, “Paid up to” month, dept or credit, payment history, and a simple “Record payment” form.
- **Rent reports and commission:** period reports list rent received and show 5% commission plus or minus adjustments. Reports print cleanly on A4 or save as PDF.
- **Payments and receipts:** part payments, full payments and blocked overpayments. Every payment gets a numbered receipt that prints cleanly on A4 or saves as PDF from the browser.
- **Voiding:** an admin can void a payment with a reason. The receipt stays on file and is marked VOID. The invoice balance opens again.
- **Maintenance and expenses:** track repairs and upkeep. A resolved maintenance issue with a cost above zero creates or updates one linked expense. Reopening or deleting the maintenance record removes that expense. Recent expenses are listed on the Maintenance page.
- **Reports:** income, expenses, net cash, occupancy, property performance, rent roll and CSV exports for rent roll, payments, invoices and expenses. Each tenant also has a printable statement.
- **Team and security:** admin and manager accounts. An admin has full access to the whole system. Managers do only the tasks ticked for them. Settings, activity log, record deletion and payment voids need an admin or the matching manager capability. Only an admin can give the Admin role or change an admin account.
- **Activity log:** records setup, sign-ins, record changes, payments, voids and settings updates.

## Requirements

- Node.js **20, 22 or 24** (22 LTS is recommended)
- MySQL 8 or MariaDB 10.6+ (Hostinger MySQL works)
- npm (comes with Node.js)

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a local MySQL database, for example `rent_system_demo`.

3. Copy `.env.example` to `.env` and set the values:

   ```ini
   NODE_ENV=development
   PORT=3000
   HOST=127.0.0.1

   DB_HOST=127.0.0.1
   DB_PORT=3306
   DB_USER=root
   DB_PASSWORD=
   DB_NAME=rent_system_demo

   SESSION_SECRET=replace_with_a_long_random_string
   ```

   The app creates its tables at startup. You do not need to run SQL by hand.

4. Start the app:

   ```bash
   npm start
   ```

   Open <http://127.0.0.1:3000>. On a new database, the app goes to `/setup` to create the first admin account. After that, `/login` is the sign-in page. `GET /healthz` returns `{"ok":true,...}` when the app and database are up.

### Demo workspace (showcase)

The sign-in page can show a demo account for visitors. Demo visitors see **sample data only**. Demo records live in a separate MySQL database, so real tenant records stay private. Your own account signs in at `/login` and sees the main database as before.

Set a separate demo database in `.env`:

```ini
DEMO_DB_NAME=rent_system_showcase
```

- `DEMO_DB_NAME` must be different from `DB_NAME`. If they match, demo mode stays off to protect real data.
- On start, the app creates the demo tables if they are missing and reloads fresh sample data. Every visitor sees the same demo.
- The demo portfolio has three properties around Dar es Salaam and Arusha, nine units, eight tenants, seven active leases, expenses and maintenance records.
- Demo sign-in (shown on the sign-in page): Admin `demo@rentsystem.test` / `Demo@12345`. A manager demo is also loaded: `demo-manager@rentsystem.test` / `Manager@12345`.
- Demo emails never match real accounts. At sign-in, the main database is checked first, then the demo database.
- In demo mode, sign-in details and team changes are locked. Other pages work and change only the demo database.
- The demo data resets on every app start. You can also load it by hand with `npm run seed`. That script targets the demo database only and never writes to the main database.
- If the demo database is missing and the database user cannot create it, the app logs a clear message and starts without demo mode. Run as root or create the database first.

### Arusha rent records (local and test only)

The local demo database is replaced with the Arusha rent records: 3 properties (Sombetini, Sokoni, Njiro), 19 rooms, 31 leases (18 active), 20 reports and 301 payments from July 2023 to November 2026.

```bash
npm run import:records -- --reset
```

Or run `node scripts/import-rent-records.js --reset`.

- This replaces **portfolio data only**: properties, rooms, tenants, leases, invoices, expenses, maintenance, reports and payments. Users and settings stay.
- The owner login stays `owner@rentsystem.test` / `Demo@12345` when you run it on the local demo database.
- The data file is `scripts/data/rent-records.json`. Report notes list corrections and unclear rents. Open **Rent reports** to print a report and read its notes.
- The script refuses to run without `--reset`. Never run it on the live Hostinger database.

### Tests

```bash
npm test
```

The test runs against a **separate test database** named `rent_system_test` by default (override with `TEST_DB_NAME`). It wipes that test database. The test starts the app on a random local port and covers first-run setup, properties and units, tenants, leases, the rent ledger (payment entry, Paid up to, dept), rent reports and 5% commission, maintenance expense sync, CSV export and manager permissions.

---

## Deploy to Hostinger Cloud Startup

Hostinger runs one long-running Node.js process. It has no inbound WebSockets or always-on background workers, so Rent System uses request-time and startup work only. Sessions and all records live in MySQL. Request timeout should stay at the default (120 seconds).

### 1. Build the upload archive

On your computer, in the project folder:

```bash
npm run package
```

This creates `dist/rent-system-hostinger.zip`. The archive excludes `node_modules`, `.env`, `.git`, `dist` and tests. Use `npm run package` again after every change.

### 2. Create the MySQL database

In Hostinger hPanel:

1. Open **Databases → MySQL Databases**.
2. Create a database and a database user. Give the user all privileges on the new database.
3. Write down the database name, user name and password.
4. Optional demo workspace: create a second database (for example `rent_demo`), assign the **same user** to it and give that user all privileges on it. Set `DEMO_DB_NAME` to that database name. Without it, the sign-in page shows no demo card.
5. Use host **`127.0.0.1`**. Do not use `localhost`; it can resolve to IPv6 and Hostinger's MySQL server may reject it.

Tables are created automatically on first start. They are not created when the database is created in hPanel.

### 3. Create the Node.js application

In hPanel, open **Websites → Manage site → Node.js** (the label can be **Advanced → Node.js** on some plans):

- **Application root:** a folder you choose, for example `rent-system`
- **Application URL:** your domain or a subdomain such as `rent.example.com`
- **Application startup file:** `server.js`
- **Node.js version:** `22` (20 or 24 also work)
- **Framework:** Express (if the field is shown)
- **Build command:** leave empty. There is no build step.

### 4. Upload the code

Option A: File Manager

1. In hPanel, open **Files → File Manager** and go to the application root folder.
2. Upload `dist/rent-system-hostinger.zip`.
3. Extract it in that folder and delete the zip file afterwards.

Option B: Git

1. The project is on GitHub as a **public** repository: <https://github.com/AsiliTechnologies/Rent-Management-System>.
2. `.env` and the real rent records in `scripts/data/` stay out of Git. They are listed in `.gitignore`. Never force-add them.
3. In hPanel, connect the repository under the Node.js application's Git/deployment settings, or pull it over SSH.

### 5. Add environment variables

In the Node.js application, open **Environment variables** and add:

| Name | Value | Notes |
| --- | --- | --- |
| `NODE_ENV` | `production` | Enables secure cookies and production error messages |
| `DB_HOST` | `127.0.0.1` | Required on Hostinger |
| `DB_PORT` | `3306` | Hostinger MySQL port |
| `DB_USER` | your DB user | e.g. `u123456789_rent` |
| `DB_PASSWORD` | your DB password | From step 2 |
| `DB_NAME` | your DB name | e.g. `u123456789_rent` |
| `SESSION_SECRET` | long random string | Required. See command below |
| `DATABASE_URL` | optional | If set, it replaces all `DB_*` values. Format: `mysql://user:password@127.0.0.1:3306/database` |
| `DEMO_DB_NAME` | optional | Separate database for the public demo workspace. Create it in hPanel and give the same database user full rights on it. Leave empty to turn demo mode off. |

Generate `SESSION_SECRET` with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Optional: leave `HOST` unset. The app listens on `0.0.0.0` in production so Hostinger's proxy can reach it. If Hostinger gives you a `PORT` variable, keep it; the app uses the provided port. Do not set `PORT` manually unless support asks for it.

Do not upload or commit your local `.env` file.

### 6. Install dependencies and start

1. In the Node.js application, click **Run npm install** (or **Install dependencies**). If you have SSH access, you can run `npm ci --omit=dev` in the application root instead.
2. Click **Start** or **Restart**.
3. Open the application **Logs** and check that the line `Rent System is running on ...` appears without errors.
4. Visit `https://your-domain/healthz`. A healthy app returns `{"ok":true,"app":"rent-system","time":"..."}`.

### 7. First-run setup

Open `https://your-domain/`. On a new database, the app opens `/setup`:

1. Enter your name, email, portfolio name, currency and time zone.
2. Choose a strong password of at least 8 characters.
3. Submit the form. You are signed in as the admin and land on the dashboard.

After the first admin exists, `/setup` closes and redirects to `/login`. All later users are added by an admin from **Team**.

### 8. Check after deploy

- Sign in as the admin.
- Open **Settings** and add your phone, email, address, payment instructions and receipt note. These print on receipts and statements.
- Add a property and units, then a tenant and a lease.
- Record a small payment on an unpaid invoice and open the receipt. Confirm that **Print / Save as PDF** looks correct in the browser print dialog.
- Create a manager from **Team**, sign in as that manager in a private window and confirm that Settings, Team, Activity log and delete actions are blocked.

### Updating the app later

1. Run `npm run package` locally.
2. Upload and extract the new archive over the old files in the application root (or pull the new Git commit).
3. If `package.json` changed, run **Run npm install** again.
4. Restart the Node.js application.

The database and its data are kept. Tables are created if missing. Existing tables are not dropped.

---

## Automatic invoices

- At startup, and at most once per hour when the **Dashboard** or **Invoices** page opens, the app creates the current month's invoice for every active lease that covers the **whole** month (lease start on or before the 1st, end on or after the last day).
- Running it again never creates duplicates: there is one invoice per lease per month.
- If a lease starts or ends part-way through a month, no automatic invoice is made for that month. Use **Invoices → New invoice**. The form fills the rent prorated by the number of covered days, and you can change it before saving.
- After you start a new lease, the automatic run happens straight away for the current month. The **Generate monthly rent invoices** box on the Invoices page lets you generate a past or current month by hand.
- A tenant can also be billed for agreed extras through **Other charges** on a manual invoice.

## Roles and limits

| Action | Admin | Manager |
| --- | --- | --- |
| Dashboard, properties, units, tenants, leases, invoices, payments, expenses, maintenance, reports | Yes | Only ticked tasks |
| Add or edit properties, units, tenants, leases, invoices, expenses, maintenance | Yes | Only ticked tasks |
| Record payments | Yes | Only with invoices and payments |
| Add or edit team members | Yes | Only with the Team task, and managers only |
| Settings and activity log | Yes | Only with settings access |
| Delete records | Yes | Only with Delete records |
| Void a payment | Yes | Only with Void payments |
| Give the Admin role or change an admin account | Yes | No |

Other safeguards:

- An invoice with payment history can no longer be edited. Voiding a payment does not remove that history.
- A lease with invoices cannot be deleted after those invoices exist.
- A unit with an active lease or lease/invoice history cannot be deleted.
- A tenant with lease history cannot be deleted.
- Payments cannot be more than the invoice balance, and future payment dates are blocked.
- You can have one or more admin accounts. The first user from `/setup` is an admin. The system always keeps at least one active admin. Only an admin can give the Admin role or change an admin account.
- Repeated failed sign-in attempts are rate limited.

## Printing and PDFs

Receipts and tenant statements are designed for A4. Open a receipt from **Payments** or an invoice, then use **Print / Save as PDF**. In the browser print dialog, choose **Save as PDF** to keep a file, or select a printer. Turn on **Background graphics** in the print options if your browser hides the green header.

The receipt footer and payment instructions come from **Settings**. The receipt shows the amount in words, what the payment covers, the invoice total, amount paid to date and the balance after the payment. Voided receipts show a clear VOID mark and keep their original receipt number.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Run the app with `server.js` |
| `npm run dev` | Run with Node's file watcher for local development |
| `npm test` | Run the workflow test against the separate test database |
| `npm run seed` | Load fresh showcase data into the separate demo database (`DEMO_DB_NAME`) |
| `npm run package` | Build `dist/rent-system-hostinger.zip` for Hostinger |
| `node scripts/reset-password.js <email> "<new password>"` | Reset an account password from the server terminal and sign that account out everywhere |

`reset-password.js` reads the same database settings as the app. On Hostinger, run it over SSH from the application root, or locally against a database you can reach. Never put the new password in a public place.

## Backups and data safety

- **No file uploads:** Rent System does not store tenant documents, photos or other uploads on the server. All records are in MySQL, so Hostinger's normal file backups plus a database backup are enough.
- **Hostinger backups:** use hPanel's backup tool on your plan, or take a manual backup before upgrades.
- **Manual database backup over SSH:**

  ```bash
  mysqldump -h 127.0.0.1 -u DB_USER -p DB_NAME > rent-system-backup-$(date +%F).sql
  ```

  Replace `DB_USER` and `DB_NAME` with your Hostinger database values. Store the backup safely; it contains tenant names, phone numbers and payment records.
- **Restore:** import the `.sql` file into an empty database, set the same `DB_*` variables, then restart the app.

## Security notes

- Passwords are hashed with bcrypt. Sessions are stored in MySQL and use an `HttpOnly`, `SameSite=Lax` cookie; in production the cookie is secure when the request comes over HTTPS.
- All forms include a CSRF token tied to the session. Changing a password or signing in creates a new session.
- Security headers are set with Helmet, including a Content Security Policy that blocks inline scripts.
- Sign-in and setup are rate limited.
- Use HTTPS on Hostinger. Force HTTPS in hPanel if it is offered.
- Keep `SESSION_SECRET` and database credentials only in Hostinger environment variables and your local `.env`. Do not commit `.env`.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| `ECONNREFUSED` or `Access denied` in the logs | Check `DB_HOST=127.0.0.1`, the full `DB_USER`/`DB_NAME` names (they often include the Hostinger account prefix), the password and that the user has privileges on the database. If `DATABASE_URL` is set, it overrides `DB_*`. |
| `/healthz` returns 503 | The app is running but the database query failed. Read the Hostinger Node.js logs and test the database credentials. |
| No demo card on the sign-in page | Check `DEMO_DB_NAME` is set and differs from `DB_NAME`, that the demo database exists, and that the app database user has full rights on it. Read the `[demo]` lines in the log. |
| Site opens `/setup` every time or redirects oddly | Confirm `users` table exists and check that `NODE_ENV=production`. Do not run the demo seed on production. |
| Everyone is signed out after a restart | `SESSION_SECRET` is missing or changed. Set one fixed long value in the environment variables. |
| Sign-in works, then redirects to login on the next click | Check HTTPS and the Hostinger proxy. Keep `NODE_ENV=production` so the app trusts Hostinger's proxy. |
| Print preview cuts the receipt | Use A4 or Letter, portrait, margins **Default** or **Minimum**, and enable **Background graphics**. |
| App shows "Something went wrong" | Read the Hostinger logs. In production the page hides internal details; the log has the real error. |
| Need to recover the admin account | Run `node scripts/reset-password.js owner-email "NewPassword123"` from the server terminal. |

## Project layout

```text
server.js               App entry point
src/app.js              Express setup, security, session and routes
src/db.js               MySQL pool and connection settings
src/schema.js           Database tables (auto-created at startup)
src/routes/             Page and form routes
src/services/           Invoice, maintenance, reporting and audit helpers
src/utils.js            Money, date, document number and validation helpers
views/                  EJS page and print templates
public/                 CSS, browser JS and SVG icons
scripts/                Demo seed, password reset and Hostinger packaging
tests/                  Workflow test (excluded from the Hostinger archive)
```
