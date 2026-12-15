# Roux Budget (budget-sync)

Zero-based envelope budgeting PWA. **No backend**: Google Drive holds the durable `budget.db` (SQLite); the browser is a cache. The repo root is deployed as-is to GitHub Pages — there is no build step.

## Stack

Plain JS, no bundler. `index.html` loads bootstrap@5.3.0 + sql.js@1.10.3 from the jsDelivr CDN, then `backend.js` → `drive.js` → `app.js` (all with a `?v=N` cache-busting query, currently `?v=34`). `drive.js` lazily loads `https://accounts.google.com/gsi/client` itself, so there is no extra script tag to manage.

- `index.html` — UI (Bootstrap 5)
- `app.js` — frontend behavior + two-way Drive sync orchestration
- `backend.js` — SQL.js (WASM SQLite) data layer; `budget.db` is a plain SQLite file
- `drive.js` — Google sign-in (Google Identity Services token model) and Drive sync
- `manifest.json` / `sw.js` — PWA; service-worker cache is named `roux-budget-web-v34`
- `icons/` — PWA icons
- `reference/` — **gitignored**, local-only copy of the old Flask/Docker version, kept for reference; never deployed

Personal financial data (`budget.db`) is intentionally **not** in this repository. Never commit one.

## Google Drive OAuth — critical constraints

- One owner-maintained OAuth client: **Web application type**, GCP project `807813400626`, client ID `807813400626-uoihghs0oj9fk47a8o1tgsb3jjacp9es` bundled at `drive.js:10`. Scopes `drive.file`, `userinfo.email`, `userinfo.profile`.
- Flow is the **Google Identity Services (GIS) token model**: `google.accounts.oauth2.initTokenClient(...)` in a popup returns an access token (~1 h) directly to the page. **No client secret, no redirect URI, no backend** — that is why a Web-application client (which normally demands a secret for the code flow) is usable here.
- **The client must list the app origins under "Authorized JavaScript origins"** (`https://jesse1287.github.io`, `http://localhost:8080`). GIS rejects unlisted origins. This is the only console-side configuration the app needs.
- **Avoid the authorization-code + PKCE flow for this app.** It needs a confidential client (Web type → `invalid_client` / "Client Secret is required"), while the public client types (Desktop/Android/iOS/TV) only accept loopback redirect URIs, so a Desktop client always fails on GitHub Pages with `redirect_uri_mismatch`. Both were verified empirically 2026-11-10 against `accounts.google.com/o/oauth2/v2/auth`; the bundled client ID changed three times that day (`uoihghs0…` Web → `v1uho4bh…` Desktop → back to `uoihghs0…` Web).
- Tokens live in `localStorage` under `budget.gsync.*` keys; there is **no refresh token** with this model. `drive.js` renews silently (`prompt: 'none'`, or on the next user gesture within 8 min of expiry) and surfaces `NOT_SIGNED_IN` when Google needs interaction — the UI then offers "Sign in with Google" (landing screen and Settings). Popups must be allowed for the site.
- After a client-ID change every signed-in device needs one tap to sign in again; that is expected migration cost, not a bug.
- Diagnostics: `Drive.debug()` (drive.js) fetches Google tokeninfo for the current access token.

## Data + sync model

- Drive's `budget.db` is the single durable copy; IndexedDB is only a local cache so the app opens before Drive is reachable.
- Save → push (media `PATCH` onto the fixed Drive file); load → pull; while open, the app polls Drive every 10 s so other signed-in devices pick up changes.
- Before each push the app compares Drive's `modifiedTime` with the last one it synced. If another device wrote in between, it stops and shows the conflict banner (use theirs / keep mine) instead of overwriting. Drive sends RFC3339 strings, so every comparison goes through `msOf()` in both `app.js` and `drive.js` — `Number('2026-11-12T10:00:00Z')` is `NaN`, which silently disabled this whole guard.
- Before creating a `budget.db`, `drive.js` looks for one (`findByName`, then `listBudgetFiles` for any `*.db` this app can see). A failed lookup aborts the upload with a visible sync error; if the budget exists under another name the push fails with `code: 'PICK_FILE'` (not retried) so the user picks it in Settings. Several `budget.db` files → the app asks which one is the user's (`renderFoundFiles`/`adoptDriveFile`) and remembers the id in `budget.gsync.file_id`. Never POST a second budget file to recover from an error.
- `Drive.listBudgetFiles()` ignores `budget-backup-*`, `budget-before-merge-*` and `budget-before-upgrade-*`, so restorable copies never appear in the "which file is mine?" list.
- Failed pushes retry with backoff (5 attempts) and immediately on the `online` event.
- The first time a pre-bucket file is opened, `Backend.loadFromBinary` keeps the untouched bytes and `app.js` uploads them once as `budget-before-upgrade-<stamp>.db` before/alongside the first save. The bytes are parked in IndexedDB (`preupgrade.db`) until Drive accepts them, so closing the tab or being offline cannot lose the safety copy. `listBudgetFiles()` ignores the `budget-before-upgrade-` prefix.
- Once a day the app uploads `budget-backup-YYYY-MM-DD.db` to Drive and keeps the last 7 (`maybeDailyBackup`). Period-close backups (`budget-backup-<timestamp>.db`) and pre-merge copies (`budget-before-merge-<timestamp>.db`) are left alone by that pruning, so a wrong category merge stays recoverable.
- Every delete offers Undo for 12 s, implemented by restoring a DB snapshot taken right before the mutation.
- First sign-in: an existing local budget is uploaded once (never silently overwritten). A new device opens the budget already in Drive; a Drive that cannot be read shows "Try again", never "start a new budget".
- New-period workflow: saves, downloads a local `.db` copy, uploads a period backup to Drive, then carries envelope balances forward (negatives included).

## Data model — the parts that are easy to break

All of this lives inside `budget.db`, so Drive sync, conflict handling, backups and snapshot Undo need no changes. `_migrate()` runs the whole `SCHEMA` on every load and every statement is `CREATE ... IF NOT EXISTS`, which is how an older Drive file gains a table a newer version added — so **never drop or rename a table or column**; old and new devices must be able to share one file during a release.

- **Transfers are a split-shaped pair, not a table.** Head `allocation` +X under `__split__`, child +X destination, child −X source; all three rows carry `source='transfer'`. `summary()` then moves the money between envelopes and the total is unchanged, and the existing split rendering groups the three rows.
- **`savings_events`** is the bank savings account, outside the checking budget. Signed `amount`, `kind` in `deposit|withdrawal|adjust`, `tx_id` points at the transaction that carried the money. The account balance is `SUM(amount)`, never cached. `savings_category` (the staging envelope in checking) and `savings_account_name` live in the `app_config` JSON.
- **Savings buckets** are earmarks inside that account: `savings_categories(id, name, goal)` plus `savings_events.category_id` and `transfer_group`. A bucket's balance is `SUM(amount)` for its rows; the account is still the sum of every row. A bucket-to-bucket move is two `kind='adjust'` rows sharing a `transfer_group` (negative from, positive to), so the total does not change and an older app still reads them as ordinary adjustments. Every savings row belongs to a bucket: `_ensureSavingsBuckets()` creates "General" and adopts any NULL row (a pre-bucket file, or a row written by an older device). A bucket with history cannot be deleted, and one leg of a transfer cannot be re-tagged. The migration is additive only (`ALTER TABLE ... ADD COLUMN`, guarded by `PRAGMA table_info`), so old and new devices can share one file during a release.
- **`credit_cards`, `credit_card_charges`, `credit_card_charge_parts`, `cc_payments`** hold card spending until the card is paid. `owed = max(0, charges − payments)` comes from a FIFO replay of the payment log, never from a cached `paid_amount`; a charge may only be edited/deleted while no payment has consumed it. A charge can be split across categories (`credit_card_charge_parts`, amounts must add up to the charge); a one-part split is normalised back to the charge's `category`, and the payment walk consumes a split charge's parts in stored order.
- **`cc_payments.tx_id` and `savings_events.tx_id` are deliberately not foreign keys.** Period close wipes `transactions`, and a cascade would erase the payment/savings history — the card would look unpaid again and the savings balance would vanish. Both ledgers must outlive transaction detail; `_deleteTransaction` removes the matching ledger row when its transaction is deleted.
- **System rows are read-only.** Rows with `source` in `transfer`, `cc_payment`, `savings`, `savings_withdrawal` are refused by `_updateTransaction` and `_splitTransaction` (and render without ✎ in the Transactions tab). Editing one leg would unbalance a pair or desync a ledger; delete the head and redo it.
- **Card payments are editable from the card, not the transaction.** `PATCH /api/credit-cards/:id/payments/:pid` with `{parts:[{category,amount}]}` rewrites the split of the `cc_payment` expense the payment was written as, so money moves between envelopes while the payment amount, the card balance and the FIFO paid state stay put (charges track paid money by amount only). It also rewrites the slice of the original charge(s) that payment consumed to the new categories — unpaid slices and slices belonging to other payments keep theirs — so the charge box shows the new paid-from categories. Sums must equal the payment to the cent; one part collapses back to a plain row. `DELETE` on the same path removes that expense, and `_deleteTransaction` takes the `cc_payments` row with it, so the charges go back to unpaid. A payment whose expense was wiped by a period close has no categories left: it reports `parts: []`, `editable: false`, refuses the PATCH with an explanation and only allows the delete.
- **Category references beyond `transactions`.** `_mergeCategory` and the review-category rename in `_saveConfig` rewrite `credit_card_charges.category`, `credit_card_charge_parts.category` and follow `savings_category`; a charge tag that names a category which no longer exists falls back to "Credit Card" at payment time instead of resurrecting it.
- **Report vs summary.** `report()` excludes `source='savings'` from spending and `source='savings_withdrawal'` from received, and returns `savings: { to, from }`. `summary()` is intentionally untouched — a deposit must still debit the Savings envelope so "Ready to move" goes down.

## Run locally

```bash
python3 -m http.server 8080   # → http://localhost:8080
```

## Deploy — GitHub Pages

- Project site from `main`, **public** repo: https://jesse1287.github.io/budget-web-google-sync/
- Repo root == deploy dir, so **use relative paths only** (`./` start_url, relative href/src).
- Cache busting has two layers: the `?v=N` query on the three local script tags in `index.html`, and the `CACHE` name in `sw.js`. A release = bump both in one commit (bump the `PRECACHE` list too if paths change).

## Git (from this machine)

- Commit identity: `Jesse1287 <jesse@users.noreply.github.com>` (already set in this repo's local git config).
- Revert points: `stable-v23` is the last build before credit-card tabs and savings buckets (`4900551`); `stable-v24` is the credit-card-tabs build (`bf7f2f9`). To revert, check out the tag on a branch, bump the service-worker `CACHE` and the three `?v=` queries **forward** (never backwards), commit and push. A cache name that moves backwards leaves phones on the bad build.
- Push with the GitHub token at `/home/Jesse/.github-token` using a **one-shot URL** (never store the token in `.git/config`) and redact it in any logged output:

```bash
cd /Volume1/Data/budget-sync
TOKEN=$(cat /home/Jesse/.github-token)
git push "https://x-access-token:${TOKEN}@github.com/Jesse1287/budget-web-google-sync.git" main 2>&1 | sed "s/${TOKEN}/<redacted>/g"
git update-ref refs/remotes/origin/main HEAD   # one-shot URL doesn't update the tracking ref
```
