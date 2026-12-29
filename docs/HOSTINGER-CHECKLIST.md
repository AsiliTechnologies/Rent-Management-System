# Hostinger deploy checklist

Short list for publishing Rent System on Hostinger Cloud Startup.

## 1. Before you upload
- [ ] Run `npm test`. All tests must pass.
- [ ] Run `npm run package`. It builds `dist/rent-system-hostinger.zip`.
- [ ] Check the zip has no `.env`, `tests/` or `node_modules/`.
- [ ] Have your real domain name ready.

## 2. Database (Hostinger hPanel)
- [ ] Create one MySQL database and one MySQL user for the app.
- [ ] Give the user full rights on that database only. Do not use `root`.
- [ ] Optional demo workspace: create a second MySQL database, assign the same user to it and give full rights on it. It holds sample data only. Never point demo mode at the real database.
- [ ] Write down the host (`127.0.0.1`), port, database name, user and password.
- [ ] Turn on the Hostinger backup plan for the database.

## 3. Environment variables (Node app settings)
Set these in the hosting panel. Do not put them in a file in the web root.
- [ ] `NODE_ENV=production`
- [ ] `DB_HOST=127.0.0.1`
- [ ] `DB_PORT=3306`
- [ ] `DB_USER=<your database user>`
- [ ] `DB_PASSWORD=<your database password>`
- [ ] `DB_NAME=<your database name>`
- [ ] `DEMO_DB_NAME=<your separate demo database name>` (optional; leave empty to hide the demo card)
- [ ] `SESSION_SECRET=<long random text, at least 32 characters>`
- [ ] `PORT=3000` only if support asks for it.

Make the secret with:
`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

If Hostinger gives you a `DATABASE_URL`, you can set that instead of the five `DB_*` values.

## 4. Upload and start
- [ ] Upload and unpack the zip in the app folder.
- [ ] Set the startup file to `server.js` and Node to version 20 or newer.
- [ ] Run `npm install --omit=dev`.
- [ ] Start the app. It creates or updates its tables on first start.
- [ ] Open `https://<your-domain>/healthz`. It must show `{"ok":true,...}`.

## 5. Domain and HTTPS
- [ ] Connect your domain to the app.
- [ ] Turn on the free SSL certificate and force HTTPS.
- [ ] Check the sign-in cookie has `Secure`, `HttpOnly` and `SameSite=Lax`.
- [ ] Check the site sends `Content-Security-Policy`, `Strict-Transport-Security` and `X-Content-Type-Options: nosniff`.

## 6. First sign-in
- [ ] Open `https://<your-domain>/setup` and create the admin account.
- [ ] Use a strong admin password. Do not use the demo password.
- [ ] Demo visitors use the separate demo database only. Keep demo users out of the real database.
- [ ] Open Settings and fill in your business name, phone, address and payment details.
- [ ] Open `/setup` again in a private window. It must send you to `/login`.
- [ ] Add one real property, one tenant and one lease to test the flow.

## 7. Final checks
- [ ] Sign in and open Dashboard, Properties, Rent ledger, Reports and one receipt.
- [ ] Sign out. Private pages must send you to `/login`.
- [ ] Try a wrong password many times. The app must show "Too many sign-in attempts".
- [ ] Confirm the database backup is on and note where to download it.
- [ ] Keep `SESSION_SECRET` safe. If it changes, all users must sign in again.
- [ ] Do not change the database directly while the app is running. Use the app pages.

## 8. PWA check
- [ ] On a phone or in Chrome, open the site and install the app ("Install app" or "Add to Home screen"). Open the installed app and sign in.
- [ ] Open two or three pages, then set the network to Offline. Open a saved page again. It must load, show the "You are offline" banner, and disable save buttons.
- [ ] Set the network back to Online. The open page must reload by itself, show fresh data, and hide the banner.

## 9. After go-live
- [ ] Watch the Node runtime log for errors in the first day.
- [ ] Download a database backup before each big change.
- [ ] Run `npm test` and re-check this list for every new release.
