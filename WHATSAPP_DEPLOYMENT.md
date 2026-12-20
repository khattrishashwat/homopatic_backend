# Meta WhatsApp Cloud API Deployment & Operations Guide

> **Scope:** MD's Homoeopathy Clinic Backend (`backend/`), Website (`homopathic/`), and Admin Panel (`admin-panel/`).
> **Policy:** WhatsApp Cloud API notifications are sent **only to customers/patients**. Admin notifications continue exclusively via Nodemailer email and Admin Panel in-app notifications.

---

## 1. Required Environment Variables (Placeholders Only)

Never commit `.env` or real credentials to Git. Configure these variables in EC2 `backend/.env`:

```env
# Feature flag (keep false until Meta templates are APPROVED)
WHATSAPP_ENABLED=false

# Meta Cloud API identifiers & credentials
WHATSAPP_PHONE_NUMBER_ID=<YOUR_META_PHONE_NUMBER_ID>
WHATSAPP_BUSINESS_ACCOUNT_ID=<YOUR_META_WABA_ID>
WHATSAPP_ACCESS_TOKEN=<YOUR_SYSTEM_USER_PERMANENT_TOKEN>
WHATSAPP_VERIFY_TOKEN=<YOUR_RANDOM_WEBHOOK_VERIFY_TOKEN>
META_APP_ID=<YOUR_META_APP_ID>
META_APP_SECRET=<YOUR_META_APP_SECRET>

# API & formatting defaults
WHATSAPP_GRAPH_API_VERSION=v21.0
WHATSAPP_DEFAULT_COUNTRY_CODE=91
WHATSAPP_TEMPLATE_LANG=en_US

# Reminder scheduler controls
SEND_APPOINTMENT_REMINDERS=true
REMINDER_HOURS_BEFORE=24
```

### Template Name & Per-Template Language Overrides
Each event resolves its template name from `WHATSAPP_TPL_*` (defaulting to `mdh_*`) and its language code from `WHATSAPP_TPL_LANG_*` (falling back to `WHATSAPP_TEMPLATE_LANG`, then `en`):

```env
WHATSAPP_TPL_APPOINTMENT_CONFIRMED=mdh_appointment_confirmed
WHATSAPP_TPL_LANG_APPOINTMENT_CONFIRMED=en_US

WHATSAPP_TPL_CONTACT_ACK=mdh_contact_acknowledgement
WHATSAPP_TPL_LANG_CONTACT_ACK=en_US

WHATSAPP_TPL_APPOINTMENT_CANCELLED_PAID=mdh_appointment_cancelled_paid
WHATSAPP_TPL_LANG_APPOINTMENT_CANCELLED_PAID=en_US

WHATSAPP_TPL_APPOINTMENT_CANCELLED_UNPAID=mdh_appointment_cancelled_unpaid
WHATSAPP_TPL_LANG_APPOINTMENT_CANCELLED_UNPAID=en_US

WHATSAPP_TPL_APPOINTMENT_MISSED=mdh_appointment_missed
WHATSAPP_TPL_LANG_APPOINTMENT_MISSED=en_US

WHATSAPP_TPL_ORDER_PAYMENT_PENDING=mdh_order_payment_pending
WHATSAPP_TPL_LANG_ORDER_PAYMENT_PENDING=en_US

WHATSAPP_TPL_ORDER_PAYMENT_COMPLETED=mdh_order_payment_completed
WHATSAPP_TPL_LANG_ORDER_PAYMENT_COMPLETED=en_US

WHATSAPP_TPL_APPOINTMENT_REMINDER_24H=mdh_appointment_reminder_24h
WHATSAPP_TPL_LANG_APPOINTMENT_REMINDER_24H=en_US

WHATSAPP_TPL_PATIENT_REGISTERED=mdh_patient_registration_confirmation
WHATSAPP_TPL_LANG_PATIENT_REGISTERED=en_US

WHATSAPP_TPL_ORDER_DISPATCHED=mdh_order_dispatched
WHATSAPP_TPL_LANG_ORDER_DISPATCHED=en_US

WHATSAPP_TPL_ORDER_DELIVERED=mdh_order_delivered
WHATSAPP_TPL_LANG_ORDER_DELIVERED=en_US

WHATSAPP_TPL_APPOINTMENT_RESCHEDULED=mdh_appointment_rescheduled
WHATSAPP_TPL_LANG_APPOINTMENT_RESCHEDULED=en_US

WHATSAPP_TPL_APPOINTMENT_MODE_CHANGED=mdh_appointment_mode_changed
WHATSAPP_TPL_LANG_APPOINTMENT_MODE_CHANGED=en_US

WHATSAPP_TPL_APPOINTMENT_COMPLETED=mdh_appointment_completed
WHATSAPP_TPL_LANG_APPOINTMENT_COMPLETED=en_US

# Reserved (no active caller; consolidated into order_payment_completed)
WHATSAPP_TPL_ORDER_CONFIRMED=mdh_order_confirmed
WHATSAPP_TPL_LANG_ORDER_CONFIRMED=en_US
```

---

## 2. Meta System User Token, Phone Number ID & WABA ID

- **Phone Number ID (`WHATSAPP_PHONE_NUMBER_ID`):** Identifies the sender phone number used in `POST https://graph.facebook.com/<version>/<PHONE_NUMBER_ID>/messages`.
- **WhatsApp Business Account ID (`WHATSAPP_BUSINESS_ACCOUNT_ID`):** Identifies the WABA owning the message templates in Meta WhatsApp Manager.
- **System User Token (`WHATSAPP_ACCESS_TOKEN`):** Generate a permanent **System User** token in Meta Business Settings with `whatsapp_business_messaging` and `whatsapp_business_management` permissions assigned to your WhatsApp Business Account. Never use temporary 24-hour user tokens in production.
- **Meta App Secret (`META_APP_SECRET`):** Found under **Meta App Dashboard → App Settings → Basic**. Used by `whatsappWebhookController.js` to validate `X-Hub-Signature-256` on incoming webhook `POST` requests.

---

## 3. Template Creation & Manual Approval in Meta WhatsApp Manager

> **Important:** Template creation and approval **must be completed manually in Meta WhatsApp Manager** under your configured WABA before setting `WHATSAPP_ENABLED=true`. Never substitute `3p_direct_integration_test_template` for production business notifications unless its body parameter count and wording match.

Create the following **Utility** templates with exact ordered positional variables (`{{1}}..{{n}}`) and matching language codes:

| Event Key | Env Var / Default Name | Lang Env Var | Vars | Exact Variable Order (`{{1}}..{{n}}`) |
|---|---|---|---|---|
| `appointment_confirmed` | `mdh_appointment_confirmed` | `WHATSAPP_TPL_LANG_APPOINTMENT_CONFIRMED` | 5 | `{{1}}` Patient Name, `{{2}}` Booking ID (`#APPT-...`), `{{3}}` Mode (`Online Consultation` / `Clinic Visit`), `{{4}}` Date (IST), `{{5}}` Time (IST) |
| `contact_acknowledgement` | `mdh_contact_acknowledgement` | `WHATSAPP_TPL_LANG_CONTACT_ACK` | 1 | `{{1}}` Visitor Name |
| `appointment_cancelled_paid` | `mdh_appointment_cancelled_paid` | `WHATSAPP_TPL_LANG_APPOINTMENT_CANCELLED_PAID` | 5 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date (IST), `{{4}}` Time (IST), `{{5}}` Amount (`Rs. ...`) |
| `appointment_cancelled_unpaid` | `mdh_appointment_cancelled_unpaid` | `WHATSAPP_TPL_LANG_APPOINTMENT_CANCELLED_UNPAID` | 4 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date (IST), `{{4}}` Time (IST) |
| `appointment_missed` | `mdh_appointment_missed` | `WHATSAPP_TPL_LANG_APPOINTMENT_MISSED` | 4 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date (IST), `{{4}}` Time (IST) |
| `order_payment_pending` | `mdh_order_payment_pending` | `WHATSAPP_TPL_LANG_ORDER_PAYMENT_PENDING` | 3 | `{{1}}` Customer Name, `{{2}}` Order Number, `{{3}}` Amount (`Rs. ...`) |
| `order_payment_completed` | `mdh_order_payment_completed` | `WHATSAPP_TPL_LANG_ORDER_PAYMENT_COMPLETED` | 3 | `{{1}}` Customer Name, `{{2}}` Order Number, `{{3}}` Amount (`Rs. ...`) |
| `appointment_reminder_24h` | `mdh_appointment_reminder_24h` | `WHATSAPP_TPL_LANG_APPOINTMENT_REMINDER_24H` | 5 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Mode, `{{4}}` Date (IST), `{{5}}` Time (IST) |
| `patient_registered` | `mdh_patient_registration_confirmation` | `WHATSAPP_TPL_LANG_PATIENT_REGISTERED` | 2 | `{{1}}` Patient Name, `{{2}}` Clinic Patient ID (`MD'sH/...`) |
| `order_dispatched` | `mdh_order_dispatched` | `WHATSAPP_TPL_LANG_ORDER_DISPATCHED` | 4 | `{{1}}` Customer Name, `{{2}}` Order Number, `{{3}}` Courier Partner, `{{4}}` Tracking Number |
| `order_delivered` | `mdh_order_delivered` | `WHATSAPP_TPL_LANG_ORDER_DELIVERED` | 2 | `{{1}}` Customer Name, `{{2}}` Order Number |
| `appointment_rescheduled` | `mdh_appointment_rescheduled` | `WHATSAPP_TPL_LANG_APPOINTMENT_RESCHEDULED` | 5 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Mode, `{{4}}` New Date (IST), `{{5}}` New Time (IST) |
| `appointment_consultation_mode_changed` | `mdh_appointment_mode_changed` | `WHATSAPP_TPL_LANG_APPOINTMENT_MODE_CHANGED` | 5 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Updated Mode, `{{4}}` Date (IST), `{{5}}` Time (IST) |
| `appointment_completed` | `mdh_appointment_completed` | `WHATSAPP_TPL_LANG_APPOINTMENT_COMPLETED` | 3 | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date (IST) |
| `order_confirmed` *(unused)* | `mdh_order_confirmed` | `WHATSAPP_TPL_LANG_ORDER_CONFIRMED` | 3 | `{{1}}` Customer Name, `{{2}}` Order Number, `{{3}}` Amount (`Rs. ...`) |

---

## 4. Webhook Configuration (Meta Dashboard & Nginx)

1. Go to **Meta App Dashboard → WhatsApp → Configuration → Webhook**.
2. Set **Callback URL** to:
   ```text
   https://<your-public-api-domain>/api/web/whatsapp/webhook
   ```
   Nginx must proxy `/api/web/whatsapp/webhook` to the Node/PM2 backend (`http://127.0.0.1:5000`) over HTTPS with a valid SSL certificate and pass through `X-Hub-Signature-256`.
3. Set **Verify token** to the exact value of `WHATSAPP_VERIFY_TOKEN` in `backend/.env`.
4. Click **Verify and save** (`GET` returns `200` with `hub.challenge`; invalid token returns `403`).
5. Under **Webhook fields**, click **Manage** and subscribe to **`messages`**.
6. Ensure your Meta App is switched to **Live** when accepting real customer delivery/read and `STOP`/`START` webhooks.

### Webhook Behavior & Reliability
- Signature validation checks `X-Hub-Signature-256` against `req.rawBody` using `META_APP_SECRET` (`401` on mismatch).
- Malformed payloads return `400`.
- Events are atomically claimed in `WebhookEvent` (`status: 'processing'` → `'processed'`). Duplicate deliveries are ignored with `200`.
- Transient database errors mark the event `'failed'` and return `500` (without leaking internal error details) so Meta automatically retries.

---

## 5. Customer Consent, Opt-In & STOP/START Handling

- **Opt-in:** All website forms (`appointment.tsx`, `contact.tsx`, `checkout.tsx`) render **unchecked-by-default** WhatsApp consent checkboxes.
- **Storage:** `WhatsAppConsent` (uniquely keyed by normalized E.164 phone digits, e.g. `919876543210`) is the authoritative source of truth. Flags are mirrored onto `Appointment`, `Order`, and normalized-matched `Patient` records.
- **Enforcement:** `checkWhatsAppEligibility()` runs on every send and every retry.
- **STOP / START:**
  - Incoming webhook messages matching `STOP`, `UNSUBSCRIBE`, `OPTOUT`, `OPT OUT`, `CANCEL WHATSAPP`, or `NO WHATSAPP` set `optedOut: true, optedIn: false` in `WhatsAppConsent` and `Patient`.
  - Incoming `START`, `UNSTOP`, or `SUBSCRIBE` restores `optedIn: true, optedOut: false`.
  - Incoming patient messages never trigger automated free-form replies.

---

## 6. Scheduler & Retry Lifecycle

Managed by `backend/src/utils/scheduler.js`:

| Schedule | Job | Behavior |
|---|---|---|
| Boot + `*/2 * * * *` | `sendWhatsAppRetries` | Retries `WhatsAppLog` rows with `retryStatus: 'scheduled'` (`429`, `5xx`, timeout, network error). Backoff: **2m → 10m → 30m** (max 3 attempts). Re-checks consent (`opted_out` → `superseded`) and entity validity (cancelled/deleted/past → `superseded`). |
| Boot + `*/5 * * * *` | `releaseAbandonedPendingAppointments` | Releases unpaid online pending appointments older than 15 minutes (unless payment was captured). |
| Boot + `*/5 * * * *` | `sendPendingOrderPaymentReminders` | Sends `order_payment_pending` for unpaid orders (`total > 0`) aged **10 min–24h** if no captured `Payment` exists. |
| `*/10 * * * *` | `reconcilePendingPayments` | Reconciles pending Razorpay payments and dispatches missed confirmation notifications. |
| Boot + `*/15 * * * *` | `sendAppointmentReminders` | Sends `appointment_reminder_24h` for `confirmed` appointments within `[REMINDER_HOURS_BEFORE - 1h, REMINDER_HOURS_BEFORE + 0.5h]` (default `23h–24.5h`) using atomic `reminder24hClaimedAt` locking (multi-PM2 safe). Controlled by `SEND_APPOINTMENT_REMINDERS`. |

### Important Status Distinction
- **`accepted` (`WhatsAppLog.status = 'sent'`, `metaStatus = 'accepted'`):** Meta Graph API accepted the send request.
- **`delivered` / `read`:** Confirmed later via Meta webhook `statuses`.
- **`failed`:** Submission or delivery failed (`transientFailure` vs permanent `4xx`).
- Disabled env (`WHATSAPP_ENABLED=false`) or missing credentials release atomic claim timestamps so notifications are not permanently blocked once enabled.

---

## 7. Monitoring WhatsApp Logs

- **PM2 Logs:**
  ```bash
  pm2 logs <api-process-name>
  ```
  Look for `[WhatsAppService]`, `[WhatsAppWebhook]`, `[WhatsAppRetry]`, and `[Scheduler]` prefixes (tokens/secrets are masked).
- **MongoDB Collections:**
  - `whatsapplogs`: `status`, `metaStatus`, `metaMessageId`, `retryCount`, `retryStatus`, `nextRetryAt`, `errorCode`, `errorMessage`, `sentAt`, `deliveredAt`, `readAt`, `failedAt`.
  - `whatsappconsents`: `phone`, `optedIn`, `optedOut`, `source`, `optOutReason`.
  - `webhookevents`: `event_id`, `event_type`, `status` (`processing`, `processed`, `failed`).

---

## 8. AWS EC2 + PM2 + Nginx Deployment & Restart Procedure

1. Pull latest code on EC2 and install production dependencies:
   ```bash
   cd /path/to/Health/backend && npm ci --omit=dev
   ```
2. Build frontends (if served by Express or deployed via Nginx):
   ```bash
   cd /path/to/Health/homopathic && npm ci && npm run build
   cd /path/to/Health/admin-panel && npm ci && npm run build
   ```
3. Run backend automated WhatsApp tests (mocked, no live messages):
   ```bash
   cd /path/to/Health/backend && node --test tests/whatsapp.test.js
   ```
4. Verify `backend/.env` has all required variables and keep `WHATSAPP_ENABLED=false` until Meta templates are **APPROVED**.
5. Reload/restart PM2 with `--update-env`:
   ```bash
   pm2 list
   pm2 restart <api-process-name> --update-env
   pm2 save
   ```
6. Reload Nginx if reverse-proxy config changed:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

---

## 9. Safe Rollback Procedure

1. **Instant Kill-Switch (Zero Redeploy):**
   - Set `WHATSAPP_ENABLED=false` in `backend/.env` and run `pm2 restart <api-process-name> --update-env`, **OR** disable **Enable WhatsApp** in **Admin Panel → Settings**.
   - Appointments, orders, Razorpay payments/refunds, emails, and Admin Panel notifications continue unaffected.
2. **Code Rollback:**
   - Check out the previous release commit, rebuild frontends if needed, and restart PM2 (`pm2 restart <api-process-name> --update-env`).
   - All newly added MongoDB fields (`reminder24hFailedAt`, `pendingPaymentWhatsappFailedAt`, `WhatsAppLog` retry fields, `Appointment.payment_status = 'refunded'`) are optional/additive and remain backward-compatible with existing data.
