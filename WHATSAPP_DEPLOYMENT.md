# Meta WhatsApp Cloud API Deployment & Operations Guide

> **Scope:** MD's Homoeopathy Clinic Backend (`backend/`) — Customer-only transactional WhatsApp notifications via Meta WhatsApp Cloud API. Admin WhatsApp notifications are intentionally disabled.

---

## 1. Files Created & Modified

### Backend Files Created
- `backend/src/models/WhatsAppLog.js` — Audit trail for outbound Meta Cloud API messages (`pending`, `sent`, `delivered`, `read`, `failed`, `skipped`).
- `backend/src/models/WhatsAppConsent.js` — Explicit WhatsApp opt-in / opt-out store keyed by E.164 phone digits (`91XXXXXXXXXX`).
- `backend/src/utils/phoneNormalizer.js` — Normalizes Indian 10-digit, `0`-prefixed, and `+91` numbers into Meta E.164 digits (`919876543210`).
- `backend/src/services/whatsappTemplates.js` — Centralized Meta template names, language code, IST (`Asia/Kolkata`) formatting, and ordered parameter builders.
- `backend/src/controllers/web/whatsappWebhookController.js` — Handles Meta `GET /webhook` challenge verification and `POST /webhook` HMAC-SHA256 (`X-Hub-Signature-256`) status updates & `STOP`/`START` consent handling.
- `backend/src/routes/web/whatsappRoutes.js` — Mounts `/webhook` GET & POST handlers.
- `backend/tests/whatsapp.test.js` — Automated unit/integration tests with mocked Meta API & models.
- `backend/WHATSAPP_DEPLOYMENT.md` — This deployment & operations guide.

### Backend Files Modified
- `backend/src/app.js` — Mounts `/api/web/whatsapp` before SPA fallbacks (reusing `req.rawBody` from global `express.json({ verify })` without affecting Razorpay `/api/web/payments/webhook`).
- `backend/src/services/whatsappService.js` — Upgraded to Meta Graph API `type: "template"` requests using Node built-in `fetch`, `AbortController` timeouts, `WhatsAppConsent` checks, `SiteSettings.notification_settings.enable_whatsapp`, and `WhatsAppLog` persistence.
- `backend/src/models/Appointment.js` — Added `whatsappOptIn`, `whatsappOptInAt`, `confirmationWhatsappSentAt`, `cancellationWhatsappSentAt`, `missedWhatsappSentAt`, `reminder24hSentAt`, `reminder24hClaimedAt`, and `reminderEmailSentAt`.
- `backend/src/models/Order.js` — Added `whatsappOptIn`, `whatsappOptInAt`, `pendingPaymentWhatsappSentAt`, and `completedPaymentWhatsappSentAt`.
- `backend/src/models/Patient.js` — Added `whatsappOptIn`, `whatsappOptOut`, `whatsappOptInAt`, and `whatsappOptOutAt`.
- `backend/src/modules/appointments/appointment.controller.js` — Forwards `whatsappOptIn` from booking payload.
- `backend/src/services/appointmentService.js` — Removed Admin WhatsApp dispatch, wired idempotent customer-only confirmation, paid/unpaid cancellation, missed appointment alerts, and reset reminder flags on reschedule.
- `backend/src/controllers/user/contactController.js` — Records `whatsappOptIn` and dispatches customer-only contact acknowledgement asynchronously.
- `backend/src/modules/orders/order.controller.js` — Forwards `whatsappOptIn` from order payload.
- `backend/src/modules/orders/order.service.js` — Stores `whatsappOptIn` and triggers atomic `notifyOrderPaymentCompleted()` on verified payment.
- `backend/src/services/paymentService.js` — Triggers atomic `notifyOrderPaymentCompleted()` on Razorpay `payment.captured`/`order.paid` webhook and `notifyAppointmentCancelled(..., { isPaidOverride: true })` on refunds.
- `backend/src/utils/scheduler.js` — Replaced daily-midnight reminder with a rolling 24h IST-aware check (`*/15 * * * *`) using atomic multi-process locking, plus delayed pending-order payment reminder (`*/5 * * * *`, 10 min–24h window).

### Website Frontend Files Modified (Consent Capture)
- `homopathic/src/services/api.ts` — Added optional `whatsappOptIn?: boolean` to `ContactPayload`, `AppointmentPayload`, and `OrderPayload`.
- `homopathic/src/lib/order-store.ts` — Added optional `whatsappOptIn?: boolean` to `CheckoutDraft.customer`.
- `homopathic/src/routes/contact.tsx` — Added explicit unchecked-by-default WhatsApp opt-in checkbox.
- `homopathic/src/routes/appointment.tsx` — Added explicit unchecked-by-default WhatsApp opt-in checkbox in Step 4.
- `homopathic/src/routes/checkout.tsx` & `homopathic/src/routes/payment.tsx` — Added explicit unchecked-by-default WhatsApp opt-in checkbox and forwarded it on order creation.

---

## 2. Required Environment Variables (Names Only)

Add these to your EC2 `backend/.env` (never commit `.env` to Git):

```env
WHATSAPP_ENABLED
WHATSAPP_PHONE_NUMBER_ID
WHATSAPP_BUSINESS_ACCOUNT_ID
WHATSAPP_ACCESS_TOKEN
WHATSAPP_VERIFY_TOKEN
META_APP_ID
META_APP_SECRET
WHATSAPP_GRAPH_API_VERSION
WHATSAPP_DEFAULT_COUNTRY_CODE
WHATSAPP_TEMPLATE_LANG
```

Optional template name overrides (if your Meta template names differ from defaults):

```env
WHATSAPP_TPL_APPOINTMENT_CONFIRMED
WHATSAPP_TPL_CONTACT_ACK
WHATSAPP_TPL_ORDER_CONFIRMED
WHATSAPP_TPL_APPOINTMENT_CANCELLED_PAID
WHATSAPP_TPL_APPOINTMENT_CANCELLED_UNPAID
WHATSAPP_TPL_APPOINTMENT_MISSED
WHATSAPP_TPL_ORDER_PAYMENT_PENDING
WHATSAPP_TPL_ORDER_PAYMENT_COMPLETED
WHATSAPP_TPL_APPOINTMENT_REMINDER_24H
```

Recommended initial non-secret configuration values:
- `WHATSAPP_ENABLED=false` (set to `true` only after Meta templates are approved and verified)
- `WHATSAPP_GRAPH_API_VERSION=v21.0`
- `WHATSAPP_DEFAULT_COUNTRY_CODE=91`
- `WHATSAPP_TEMPLATE_LANG=en`

---

## 3. Meta WhatsApp Manager Templates to Create & Approve (Utility Category)

Create these **Utility** templates in Meta WhatsApp Manager before setting `WHATSAPP_ENABLED=true`. Parameter order (`{{1}}`, `{{2}}`, ...) must match exactly:

| Event | Env Var / Default Name | Parameters (`{{1}}..{{n}}`) |
|---|---|---|
| 1. Appointment – Patient | `mdh_appointment_confirmed` | `{{1}}` Patient Name, `{{2}}` Booking ID (`#APPT-...`), `{{3}}` Mode (`Online Consultation` / `Clinic Visit`), `{{4}}` Date (IST), `{{5}}` Time (IST) |
| 2. Contact Form – User | `mdh_contact_acknowledgement` | `{{1}}` Visitor Name |
| 3 & 8. Order / Payment Completed *(consolidated)* | `mdh_order_payment_completed` | `{{1}}` Customer Name, `{{2}}` Order Number (`ORD-...`), `{{3}}` Amount (`Rs. ...`) |
| 4. Appointment Cancellation – Paid | `mdh_appointment_cancelled_paid` | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date, `{{4}}` Time, `{{5}}` Amount |
| 5. Appointment Cancellation – Unpaid | `mdh_appointment_cancelled_unpaid` | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date, `{{4}}` Time |
| 6. Missed Appointment | `mdh_appointment_missed` | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Date, `{{4}}` Time |
| 7. Product Order – Payment Pending | `mdh_order_payment_pending` | `{{1}}` Customer Name, `{{2}}` Order Number, `{{3}}` Amount |
| 9. Appointment Reminder – 24h | `mdh_appointment_reminder_24h` | `{{1}}` Patient Name, `{{2}}` Booking ID, `{{3}}` Mode, `{{4}}` Date, `{{5}}` Time |

*(Note: `mdh_order_confirmed` is also registered in `whatsappTemplates.js` for optional future fulfillment/dispatch notifications without duplicating payment-completion messages.)*

---

## 4. Deploying / Restarting the EC2 Backend

The repository includes `backend/package.json` (`"start": "node server.js"`), `backend/Dockerfile`, and `backend/docker-compose.yml` (service `api` on port `5000`). No PM2 or Nginx configuration file is committed in the repository, so inspect which process manager is active on your EC2 host first:

1. **Pull latest code & build frontend (if serving `homopathic/dist` from Express):**
   ```bash
   cd /path/to/Health/homopathic && npm ci && npm run build
   cd /path/to/Health/backend && npm ci --omit=dev
   ```
2. **Update `backend/.env`** with the variables listed in Section 2.
3. **Restart using whichever runtime your EC2 instance uses:**
   - **If running via Docker Compose (`backend/docker-compose.yml`):**
     ```bash
     cd /path/to/Health/backend
     docker compose up -d --build api
     docker compose logs -f api
     ```
   - **If running via PM2 on EC2:**
     Check the process name first with `pm2 list`, then restart it:
     ```bash
     pm2 list
     pm2 restart <your-api-process-name> --update-env
     pm2 logs <your-api-process-name>
     ```

---

## 5. Meta Dashboard Webhook Configuration

1. Go to **Meta App Dashboard → WhatsApp → Configuration → Webhook**.
2. Set **Callback URL** to:
   ```text
   https://<your-public-api-domain>/api/web/whatsapp/webhook
   ```
   *(Must be HTTPS with a valid SSL certificate routed to your Express backend port `5000`.)*
3. Set **Verify token** to the exact value of `WHATSAPP_VERIFY_TOKEN` in `backend/.env`.
4. Leave **Attach a client certificate to Webhook requests** unchecked.
5. Click **Verify and save**.
6. Under **Webhook fields**, click **Manage** and subscribe to **`messages`**.
7. Toggle your Meta App from **Development** to **Live (Published)** when ready for real delivery/read webhooks.

---

## 6. Testing Webhook Endpoints Safely

### Test GET Verification
```bash
curl -i "https://<your-public-api-domain>/api/web/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=<YOUR_WHATSAPP_VERIFY_TOKEN>&hub.challenge=123456"
```
Expected: `HTTP/2 200` with body `123456`. Wrong token must return `403`.

### Test POST Signature Rejection & Valid Processing
- Unsigned / invalid signature test (safe against production):
  ```bash
  curl -i -X POST "https://<your-public-api-domain>/api/web/whatsapp/webhook" \
    -H "Content-Type: application/json" \
    -H "X-Hub-Signature-256: sha256=invalid" \
    -d '{"object":"whatsapp_business_account","entry":[]}'
  ```
  Expected: `HTTP/2 401` (`{"success":false,"message":"Invalid webhook signature"}`).
- Use Meta Dashboard's **Test** button under **Webhook fields → messages** to verify `POST` signature validation end-to-end without sending any customer message.

---

## 7. Checking Logs & Delivery Status

- **Application Logs:** Check `docker compose logs -f api` or `pm2 logs <process-name>` for `[WhatsAppService]` and `[WhatsAppWebhook]` entries (no tokens or secrets are logged).
- **MongoDB Audit Collections:**
  - `whatsapplogs` (`WhatsAppLog` model): inspect `status` (`pending`, `sent`, `delivered`, `read`, `failed`), `metaMessageId`, `errorCode`, `errorMessage`, `sentAt`, `deliveredAt`, `readAt`.
  - `whatsappconsents` (`WhatsAppConsent` model): inspect `optedIn`, `optedOut`, `source`, `optOutReason`.
  - `webhookevents` (`WebhookEvent` model): inspect `whatsapp.status.*` and `whatsapp.message.*` deduplication records.

---

## 8. Safe Rollback Procedure

1. **Instant Kill-Switch (Zero Code Change / Zero Redeploy):**
   - Set `WHATSAPP_ENABLED=false` in `backend/.env` and restart the API process, **OR** toggle **Enable WhatsApp Notifications** (`notification_settings.enable_whatsapp = false`) in the Admin Panel Settings.
   - All appointments, orders, Razorpay payments, emails, and Admin Panel notifications continue working normally.
2. **Code Rollback:**
   - Revert the commit / deploy previous release and restart via `docker compose up -d --build api` or `pm2 restart <process-name>`.
   - Existing MongoDB collections (`appointments`, `orders`, `patients`) remain backward-compatible because all newly added fields are optional with safe defaults.
