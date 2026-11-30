# TEDDY TECH BOT DEPLOYER — Multi-user edition

A multi-user Heroku bot deployment portal with Teddy Coins, MongoDB Atlas, Paystack and per-user app ownership.

## Features
- Public user registration and sign-in.
- Admin account seeded from `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
- MongoDB Atlas stores accounts, sessions, wallets, payments, deployments and transaction history.
- Each account gets one free 24-hour hosting trial; afterward, hosting costs 10 coins for 30 days or 20 coins for 60-day Premium.
- Coin pricing: **10 coins = KSh 50**. KES packs can be purchased through Paystack.
- USD checkout is card-only and starts at Paystack's **$2 minimum**. Default configured rate is $0.40 per 10 coins, so USD checkout starts at 50 coins ($2). Change `USD_PER_10_COINS` only after checking Paystack minimums and your intended price.
- Paystack payments are verified server-side before coins are credited. Callback and signed webhook processing are idempotent.
- Regular users can see and manage only deployments owned by their account. Admin accounts retain global visibility for support and administration.
- The built-in catalogue contains TEDDY-XMD ULTRA, JUNE ULTRA and CYPHERX BOT. Their GitHub repositories are configured by the administrator; customers do not enter repository URLs. Each bot has a **Get SESSION_ID** link that opens the pairing website. A SESSION_ID is required for every deployment.
- Heroku setup/build logs, runtime logs, restart, redeploy and delete actions.
- Failed paid Heroku setup/build automatically refunds the hosting coins charged. Free-trial deployments do not generate coin refunds.



## Additional community bots

The built-in catalogue also includes these community repositories. The deployer loads each repository's live `app.json` when selected, so the environment-variable form follows that bot's manifest rather than assuming every bot uses the same session variable.

| Bot | Repository | Developer profile | Pairing |
|---|---|---|---|
| PRETTY-MD | https://github.com/xhyphertech/Pretty-md | https://github.com/xhyphertech | https://xhyphertech.com/ |
| CYNTRON-X | https://github.com/mgazah/Cyntron-X | https://github.com/mgazah | No dedicated pairing URL was documented in its README; provide `SESSION_ID` manually |
| PRINCE-MDX | https://github.com/HayMosh1116/HAYMOSH_BOTV2 | https://github.com/HayMosh1116 | https://haymoshmdx-production-2ed6.up.railway.app/pairing |
| KEITH-MD | https://github.com/kkeizza/Keith | https://github.com/kkeizza | https://keithsite.lol/keithpair |
| ULTRA GURU MD | https://github.com/GuruhTech/ULTRA-GURU | https://github.com/GuruhTech | https://ultra-guru-pair-1.onrender.com/pair |

The catalogue's **Developer profile** link opens the repository owner's GitHub profile. The **Get Session ID** action is disabled when a repository does not publish a pairing page. Bot-specific required and optional variables are loaded from that repository's `app.json`; secrets such as MongoDB and API keys should be entered only in the deployment form and never committed to source control.

## Heroku deployment configuration

Set these in **Heroku Dashboard → your app → Settings → Config Vars** (do not commit secrets):
- `ADMIN_EMAIL` and `ADMIN_PASSWORD` — administrator login (password at least 8 characters).
- `HEROKU_API_KEY` — Heroku Platform API key.
- `MONGODB_URI` — MongoDB Atlas connection string; allow Heroku's outbound access in Atlas Network Access.
- `SESSION_SECRET` — unique random secret, at least 32 characters.
- `PUBLIC_URL` — this panel's complete HTTPS URL, e.g. `https://your-panel.herokuapp.com`.
- `PAYSTACK_SECRET_KEY` — only needed for Paystack top-ups.
- `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ADMIN_CHAT_ID` — needed for Telegram receipt notifications/approval. Start a private chat with the bot using `/start` first.
- `BINANCE_PAY_UID` and/or `BINANCE_PAY_EMAIL` — manual Binance Pay receiving details.
- `PROTECTED_APP_NAMES` — comma-separated names of this panel and any apps customers must not manage.

Hosting: one free 24-hour trial per account, then 10 coins for 30 days or 20 coins for 60 days. Renewals are available from My Applications. 10 coins cost KSh 50. USD pricing is $0.40 per 10 coins with a $2 checkout minimum (50 coins). Set `NODE_ENV=production` (recommended). Heroku supplies `PORT` automatically.

**Security:** Never commit credentials or share a ZIP containing live secrets. `config.js` reads environment variables and no longer supplies a default admin account/password. Rotate any credentials previously included in an older ZIP.

## First admin login
On first startup, the app creates the admin user using `ADMIN_EMAIL` and `ADMIN_PASSWORD`. The admin email and password are read from `config.js`; replace the placeholders before the first startup. If that email already exists in MongoDB, its role is promoted to `admin`; its password is not overwritten. To preserve your existing login, set the same admin email/password you currently use before the first startup with this MongoDB database.

## Paystack setup
1. Add your Paystack secret key to `PAYSTACK_SECRET_KEY` in Heroku Config Vars.
2. Set the Paystack webhook URL to `https://YOUR-PANEL-DOMAIN/api/payments/webhook`.
3. Test with Paystack test keys first.
4. For USD card payments, your Kenya-based Paystack account must be enabled to accept USD/international payments. Paystack's current USD transaction minimum is $2.00. The default pack price therefore requires at least 50 coins for USD checkout.
5. Payment value is only credited after server-side verification of successful status, amount, currency and customer email.

## Deploy a bot
1. Sign up or sign in.
2. Buy Teddy Coins. KES allows 10 coins for KSh 50. USD card checkout has a $2 minimum.
3. Select a bot category, enter its public GitHub repository URL and branch.
4. Load `app.json` to confirm the repository is deployable and enter required environment variables.
5. Enter a unique Heroku app name and deploy. The first deployment starts the one-time 24-hour free trial; after it has been used, choose 30 days for 10 coins or 60-day Premium for 20 coins.
6. In My applications, use **Environment variables** to view and edit that app’s Heroku Config Vars. Save changes to apply them; set a variable to `null` in the JSON editor to remove it. Only the app owner (or admin) can edit its variables.
7. View the live Heroku build logs. If Heroku reports a failed paid setup/build, the hosting charge is refunded automatically. Renew active hosting from My Applications.

## Important
- This version deploys **public GitHub repositories**. Private repositories are not supported by Heroku's unauthenticated source tarball URL.
- Each user's app list and management actions are filtered by ownership stored in MongoDB. Admin has global access.
- Do not commit real API keys, MongoDB URI, admin password or session secret to GitHub.


## WhatsApp pairing website

The **Get SESSION_ID** buttons open the configured pairing website: `https://teddyxmdpair-60b69f1c4cee.herokuapp.com/`. The URL can be overridden using the `PAIRING_WEBSITE_URL` Heroku Config Var. Generate a session there, copy it, then return to the deployer and paste it into the SESSION_ID field.

## Heroku app name suggestions
The Deploy a bot page includes a configurable name prefix (default: `teddyxhost`), a **Suggest available name** button, and a **Check custom name** button. Suggestions append a random suffix (for example, `teddyxhost-a1b2c3`) and check the connected Heroku account before displaying the name. Users can edit the suggested name or enter their own. Heroku is the final authority for global name availability; if another Heroku customer claims a name between the pre-check and deployment, the deployment is rejected and the coin charge is refunded. Change the default prefix in `config.js` using `DEFAULT_HEROKU_APP_PREFIX`.


### WhatsApp support contact

Set `SUPPORT_WHATSAPP` in `config.js` to your WhatsApp number in international format using digits only (default: `254799963583`). The website displays a floating **WhatsApp Support** button on the login and dashboard screens, plus a support link on the sign-in page.


## Built-in bot pairing links

The Get SESSION_ID button opens the pairing page documented by each bot's official repository README:

- TEDDY-XMD ULTRA: https://teddyxmdpair-60b69f1c4cee.herokuapp.com/
- JUNE ULTRA: https://pair-junex.onrender.com/ (Pair Code 1)
- CYPHERX BOT: https://pair.cypherxbot.space/ (Server 1)

These links are configured per bot; the deployer does not send every bot to the TEDDY-XMD pairing page.

## Health check
The panel exposes `GET /health` (HTTP 200 JSON) for basic uptime checks. Heroku routes traffic to the process listening on its assigned `PORT`; do not hardcode a production port.


## Telegram Binance receipt approval
4. Restart/redeploy the panel. It registers the Telegram webhook automatically. Check Heroku logs for `Telegram webhook registered`.
5. Submit a test Binance receipt. The Telegram message should include APPROVE and REJECT buttons. Only the configured Telegram admin user can use them.

Telegram delivery errors are now returned to the dashboard instead of silently reporting that a receipt was sent. If the Telegram settings are missing or invalid, fix them in Heroku Config Vars and retry the receipt upload.

## Login-gated dashboard and one-time promo codes

The dashboard (including Deploy) remains hidden until `/api/me` confirms a signed-in session. The deployment and wallet APIs remain authenticated. Admins can create coin promo codes in **Admin panel → Promo codes**, review their state, and revoke codes that have not yet been claimed. Customers redeem codes in **Wallet → Have a promo code?**. Each code is globally single-use; successful redemption credits the wallet and creates a wallet transaction in the same MongoDB transaction. See `PROMO-CODES.md` for the redemption flow and deployment checks.


## Growth features added

- Each account receives a unique referral code. New registrations may use `/?ref=CODE`.
- The referrer earns **10 Teddy Coins** once the referred user completes their first successful, non-refunded paid deployment (Heroku web dyno reaches `running`). Self-referrals are not attributed.
- Signed-in customers can find their referral link and referral statistics in the Wallet page.
- Admin analytics now include distinct paying users, paid conversion, successful deployments, and referral counts.
- Optional SMTP activation reminders run hourly: first reminder after 24 hours and a second after 72 hours for users who have not completed a successful coin top-up. Reminder emails include an unsubscribe link. Customers must opt in using the registration checkbox or Wallet email preference; existing users are not automatically subscribed.

### SMTP configuration

Set these Heroku Config Vars to enable automatic reminder emails:

```env
SMTP_HOST=smtp.your-provider.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-smtp-username
SMTP_PASS=your-smtp-password
SMTP_FROM=Teddy Tech <no-reply@your-domain.com>
```

If SMTP is not configured, email reminders remain disabled and the app continues to run normally. Use an authenticated sender/domain and comply with your email provider's sending policies.

## Email verification (Brevo SMTP)

New customer registrations now require a six-digit email verification code before the user can access the dashboard. Codes expire after 10 minutes, allow up to five attempts, and can be resent after a 60-second cooldown. Existing accounts are grandfathered as verified during startup so current customers and administrators are not locked out.

Configure these Heroku Config Vars:

```text
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-brevo-smtp-login
SMTP_PASS=your-brevo-smtp-key
SMTP_FROM=your-verified-sender-address
```

In Brevo, verify the sender address under **Settings → Senders, Domains & IPs**. The SMTP login is the value shown as **Login** in Brevo; the SMTP password is the generated SMTP key. Do not use a Brevo API key as the SMTP password.

**IP restriction warning:** If Brevo has SMTP IP authorization enabled for the account, requests from Heroku will be rejected unless the sending IP is authorized. Heroku dyno outbound IPs are not generally fixed on standard dynos. If this restriction is enabled, use a supported static-egress solution or switch the application mail transport to Brevo's transactional email API. Do not assume an SMTP key alone bypasses the IP restriction.

## Email password reset

The sign-in screen includes **Forgot password?**. Customers enter their account email and receive a single-use password reset link. Links expire after 30 minutes; tokens are stored only as HMAC hashes. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` in Heroku Config Vars. `PUBLIC_URL` should point to the public website URL so reset links return to the correct site.


## Multi-bot catalogue update

The deployer now loads the configured public GitHub repositories and each bot's `app.json` at deployment time. Pairing links are maintained per bot in `config.js`. TEDDY-XMD uses its `SESSION_ID` only; other repositories use the session key declared by their own manifest (`SESSION` or `SESSION_ID`). Any additional required app.json fields are requested only when that repository requires them.


## Hosting plans and automatic expiry

- Every user account can claim one free 24-hour hosting trial. The trial begins with the first deployment; all bots deployed by that account during the active trial share the same expiry time.
- After the trial has been used, a 30-day hosting period costs 10 Teddy Coins.
- The 60-day Premium hosting period costs 20 Teddy Coins.
- Users can renew an active deployment for 30 days (10 coins) or 60 days (20 coins) from the My Applications page.
- The application displays its expiry date and remaining days/hours.
- A background server job checks expired deployments every minute and deletes the corresponding Heroku apps. If a deletion fails, it is retried on a later sweep.
- Existing deployments without an expiry date are migrated to a 30-day period measured from their original charged/created date.

Keep the web dyno running for the expiry worker to execute. The expiry timestamps are stored in MongoDB, so they survive application restarts.

## Community bot suggestions

Signed-in users can submit a bot name, HTTPS GitHub repository, HTTPS pairing website, optional developer profile and description, branch, and session variable (`SESSION_ID` or `SESSION`). Suggestions are stored as pending and are never deployable until an administrator approves them in **Admin panel → Bot suggestions**. Approval validates that the repository exposes a readable `app.json`, then adds the bot to the live deployment catalogue. Rejections can include an admin note. If `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ADMIN_CHAT_ID` are configured, new suggestions also trigger an admin Telegram notification; the admin panel remains the source of truth.
