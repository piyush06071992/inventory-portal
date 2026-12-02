const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const Razorpay = require("razorpay");
const admin = require("firebase-admin");
const crypto = require("crypto");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");

// Secrets are stored in Google Cloud Secret Manager, not in GitHub source code.
const razorpayKeyId = defineSecret("RAZORPAY_KEY_ID");
const razorpayKeySecret = defineSecret("RAZORPAY_KEY_SECRET");
const razorpayWebhookSecretOld = defineSecret("RAZORPAY_WEBHOOK_SECRET_OLD");
const razorpayWebhookSecretNew = defineSecret("RAZORPAY_WEBHOOK_SECRET_NEW");
// Supabase (new database). The service key lives in Secret Manager as SUPABASE_SERVICE_KEY.
const SUPABASE_URL = "https://tgfxahzocugrbrjdjikp.supabase.co";
const supabaseServiceKey = defineSecret("SUPABASE_SERVICE_KEY");
// Gemini key for the AI bill scanner lives in Secret Manager (never in source code).
const geminiApiKey = defineSecret("GEMINI_API_KEY");

// Calls a server-only Supabase database function.
async function supabaseRpc(fnName, args) {
  const key = supabaseServiceKey.value();
  const headers = { "Content-Type": "application/json", apikey: key };
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`; // legacy service_role key
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: "POST", headers, body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Supabase ${fnName} failed (${res.status}): ${text}`);
    err.supabaseBody = text;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

if (!admin.apps.length) {
  admin.initializeApp();
}

// Razorpay client is created inside the request using secrets from Secret Manager.

// Works out which shop (10-digit phone) a logged-in user belongs to.
function shopPhoneFromAuth(auth) {
  if (!auth || !auth.token) return null;
  const t = auth.token;
  if (typeof t.shop === "string" && /^\d{10}$/.test(t.shop)) return t.shop;
  const emailMatch = /^(\d{10})@businesssaarthi\.com$/.exec(t.email || "");
  if (emailMatch) return emailMatch[1];
  const phoneMatch = /^\+91(\d{10})$/.exec(t.phone_number || "");
  if (phoneMatch) return phoneMatch[1];
  return null;
}

// --- 1. RENT ORDER FUNCTION (UNIVERSAL FALLBACK + SHOP-SPECIFIC DISCOUNT OVERRIDE) ---
exports.createRentOrder = onRequest({
  cors: true,
  secrets: [razorpayKeyId, razorpayKeySecret]
}, async (req, res) => {
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "POST");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    res.status(204).send("");
    return;
  }

  if (req.method !== "POST") {
    return res.status(405).send("Method Not Allowed");
  }

  try {
    const { phone, planType } = req.body;

    // 1. Fetch Universal Default Fees from settings/pricing document
    const pricingDoc = await admin.firestore().collection('settings').doc('pricing').get();
    let universalMonthly = 700;
    let universalAnnual = 8000;

    if (pricingDoc.exists) {
      universalMonthly = parseFloat(pricingDoc.data().monthlyFee || 700);
      universalAnnual = parseFloat(pricingDoc.data().annualFee || 8000);
    }

    let targetFeeRupees = planType === 'annual' ? universalAnnual : universalMonthly;

    // 2. Check if this specific shop has an individual custom fee override / discount set
    if (phone) {
      const companyDoc = await admin.firestore().collection('companies').doc(phone).get();
      if (companyDoc.exists && companyDoc.data().customFeeAmount) {
        // Use shop-specific custom override if present
        targetFeeRupees = parseFloat(companyDoc.data().customFeeAmount);
      }
    }

    const options = {
      amount: Math.round(targetFeeRupees * 100), // Converted securely to paise
      currency: "INR",
      receipt: "receipt_" + Math.random().toString(36).substring(7),
      // IMPORTANT: Embed the phone & plan securely inside the order so the webhook receives it!
      notes: {
        phone: phone || "UNKNOWN",
        planType: planType || "monthly"
      }
    };

    const razorpay = new Razorpay({
      key_id: razorpayKeyId.value(),
      key_secret: razorpayKeySecret.value(),
    });
    const order = await razorpay.orders.create(options);
    res.status(200).send(order);
  } catch (error) {
    console.error("Razorpay Error:", error);
    res.status(500).send({ error: "Failed to create order", details: error.message });
  }
});

// --- 1.5. RAZORPAY WEBHOOK (100% SECURED) ---
exports.razorpayWebhook = onRequest({
  cors: true,
  secrets: [razorpayWebhookSecretOld, razorpayWebhookSecretNew, razorpayKeyId, razorpayKeySecret]
}, async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];

    // Accept the current and replacement webhook secrets during rotation.
    // This avoids losing notifications while the Razorpay dashboard is updated.
    const webhookSecrets = [
      razorpayWebhookSecretOld.value(),
      razorpayWebhookSecretNew.value()
    ].filter(Boolean);

    const isValidSignature = webhookSecrets.some((secret) => {
      const expected = crypto
        .createHmac("sha256", secret)
        .update(req.rawBody)
        .digest();
      let received;
      try {
        received = Buffer.from(signature || "", "hex");
      } catch (_) {
        return false;
      }
      return expected.length === received.length &&
        crypto.timingSafeEqual(expected, received);
    });

    if (!isValidSignature) {
      console.error("Invalid Razorpay webhook signature");
      return res.status(400).send("Invalid signature");
    }

    // 2. Process the verified payment
    if (req.body.event === "payment.captured") {
      const payment = req.body.payload.payment.entity;

      // Shop and plan come from the ORDER our server created (createRentOrder),
      // never from the browser, so nobody can pay the monthly price for a year.
      if (!payment.order_id) {
        console.error("Webhook: payment without order", payment.id);
        return res.status(200).send("OK");
      }
      const razorpay = new Razorpay({
        key_id: razorpayKeyId.value(),
        key_secret: razorpayKeySecret.value(),
      });
      const order = await razorpay.orders.fetch(payment.order_id);
      const phone = order.notes?.phone;
      const planType = order.notes?.planType === "annual" ? "annual" : "monthly";
      const amountPaid = payment.amount / 100;

      if (payment.amount < order.amount) {
        console.error(`Webhook: underpaid order ${order.id} (${payment.amount} < ${order.amount})`);
        return res.status(200).send("OK");
      }

      if (phone && /^\d{10}$/.test(phone)) {
        const companyRef = admin.firestore().collection('companies').doc(phone);
        const newExpiry = await admin.firestore().runTransaction(async (tx) => {
          const doc = await tx.get(companyRef);
          if (!doc.exists) return null;
          // Razorpay can send the same event more than once: count each payment once.
          if (doc.data().lastPaymentId === payment.id) return "duplicate";

          const now = new Date();
          const daysToAdd = planType === 'annual' ? 365 : 30;
          let baseDate = now;
          if (doc.data().licenseEndsAt) {
            const currentExpiry = new Date(doc.data().licenseEndsAt);
            if (currentExpiry > now) baseDate = currentExpiry; // add to existing balance
          }
          const expiry = new Date(baseDate.getTime() + (daysToAdd * 24 * 60 * 60 * 1000)).toISOString();

          tx.update(companyRef, {
            paymentStatus: planType === 'annual' ? "PAID_ANNUAL" : "PAID_MONTHLY",
            status: "ACTIVE",
            customFeeAmount: amountPaid,
            subscriptionTier: planType === 'annual' ? "Annual Subscription" : "Monthly Subscription",
            licenseStartsAt: now.toISOString(),
            licenseEndsAt: expiry,
            trialEndsAt: expiry,
            lastPaymentId: payment.id,
            lastPaymentDate: now.toISOString(),
            lockReason: FieldValue.delete()
          });
          tx.set(companyRef.collection('payment_receipts').doc(payment.id), {
            paymentId: payment.id,
            orderId: order.id,
            planType: planType,
            amountPaid: amountPaid,
            validUntil: expiry,
            method: payment.method || null,
            status: "SUCCESS",
            timestamp: now.toISOString()
          });
          return expiry;
        });

        console.log(`Webhook: account ${phone} -> ${newExpiry}`);
      }
    }

    // Always return 200 OK so Razorpay stops retrying
    res.status(200).send("OK");
  } catch (error) {
    console.error("Webhook Error:", error);
    res.status(500).send("Error processing webhook");
  }
});

// --- 1.6. MANUAL UPI PAYMENT PROOF: SWITCHED OFF ---
// Subscriptions are paid only through Razorpay (createRentOrder + razorpayWebhook).
// Kept as a function that always refuses, so automatic deploys never need to
// delete a live function (which would stop the GitHub deploy for confirmation).
exports.submitPaymentProof = onCall(async () => {
  throw new HttpsError('failed-precondition', 'Manual UPI payments are no longer accepted. Please pay with Razorpay from your dashboard.');
});

// =============================================================================
// --- 3. LOGIN SECURITY: PIN IS THE REAL PASSWORD, EACH STAFF HAS OWN LOGIN ---
// =============================================================================
// Owner login:  <shopPhone>@businesssaarthi.com        password = 6-digit PIN
// Staff login:  staff-<shopPhone>-<staffPhone>@businesssaarthi.com  password = PIN
// Every login carries claims {shop, shopRole, staffId?, role:'authenticated'}.
// Firestore rules and Supabase both read these claims.
// PINs are never stored in the database any more.

const LOGIN_DOMAIN = "businesssaarthi.com";
const ownerEmail = (shop) => `${shop}@${LOGIN_DOMAIN}`;
const staffEmail = (shop, staffPhone) => `staff-${shop}-${staffPhone}@${LOGIN_DOMAIN}`;
const staffUid = (shop, staffId) => `staff_${shop}_${staffId}`.slice(0, 128);
const isPhone = (v) => typeof v === "string" && /^\d{10}$/.test(v);
const isPin = (v) => typeof v === "string" && /^\d{6}$/.test(v);
const newPin = () => String(crypto.randomInt(100000, 1000000));

const ownerClaims = (shop) => ({ shop, shopRole: "owner", role: "authenticated" });
const staffClaims = (shop, staffId) => ({ shop, shopRole: "staff", staffId, role: "authenticated" });

// The caller is the owner of a shop (new owner claims, the owner email account, or phone OTP).
function ownerShopFromAuth(auth) {
  if (!auth || !auth.token) return null;
  const t = auth.token;
  if (t.shopRole === "owner" && isPhone(t.shop)) return t.shop;
  if (t.shopRole === "staff") return null;
  const emailMatch = /^(\d{10})@businesssaarthi\.com$/.exec(t.email || "");
  if (emailMatch) return emailMatch[1];
  const phoneMatch = /^\+91(\d{10})$/.exec(t.phone_number || "");
  if (phoneMatch) return phoneMatch[1];
  return null;
}

// Slows down PIN guessing: 5 wrong tries -> 15 minutes wait.
async function guardAttempt(key, fn) {
  const ref = admin.firestore().collection("login_guard").doc(key);
  const snap = await ref.get();
  const g = snap.exists ? snap.data() : {};
  if (g.lockedUntil && g.lockedUntil.toMillis() > Date.now()) {
    throw new HttpsError("resource-exhausted", "Too many wrong PIN attempts. Please try again after 15 minutes.");
  }
  const ok = await fn();
  if (ok) {
    if (snap.exists) await ref.delete();
    return;
  }
  const fails = (g.fails || 0) + 1;
  await ref.set({
    fails: fails >= 5 ? 0 : fails,
    lockedUntil: fails >= 5 ? Timestamp.fromMillis(Date.now() + 15 * 60 * 1000) : null,
  });
  throw new HttpsError("permission-denied", "Incorrect mobile number or PIN.");
}

// Create or update the owner's login so that its password is the PIN.
async function setOwnerLogin(shop, pin, extraUid) {
  let user;
  try {
    user = await admin.auth().getUserByEmail(ownerEmail(shop));
    await admin.auth().updateUser(user.uid, { password: pin, disabled: false });
  } catch (e) {
    if (e.code !== "auth/user-not-found") throw e;
    user = await admin.auth().createUser({ email: ownerEmail(shop), password: pin });
  }
  await admin.auth().setCustomUserClaims(user.uid, ownerClaims(shop));
  await admin.auth().revokeRefreshTokens(user.uid); // old sessions (old shared password) end
  if (extraUid && extraUid !== user.uid) {
    // Also tag the phone-OTP login (optional: never fail sign-up because of it).
    await admin.auth().setCustomUserClaims(extraUid, ownerClaims(shop))
      .catch((e) => console.warn("Could not tag OTP login", extraUid, e.code));
  }
  // The PIN no longer lives in the database.
  await admin.firestore().collection("companies").doc(shop)
    .update({ securePin: FieldValue.delete() }).catch(() => {});
  return user.uid;
}

// Create or update a staff member's own login.
async function setStaffLogin(shop, staffId, staff, pin) {
  const uid = staffUid(shop, staffId);
  const props = {
    email: staffEmail(shop, staff.phone),
    disabled: staff.status !== "Active",
    displayName: staff.name || null,
  };
  if (pin) props.password = pin;
  try {
    await admin.auth().updateUser(uid, props);
  } catch (e) {
    if (e.code !== "auth/user-not-found") throw e;
    if (!pin) return false; // no login yet: nothing to sync
    await admin.auth().createUser({ uid, ...props });
  }
  await admin.auth().setCustomUserClaims(uid, staffClaims(shop, staffId));
  if (props.disabled || pin) await admin.auth().revokeRefreshTokens(uid);
  await admin.firestore().collection("companies").doc(shop).collection("staff").doc(staffId)
    .update({ securePin: FieldValue.delete() }).catch(() => {});
  return true;
}

// Paid SMS protection: the browser asks here BEFORE sending any OTP SMS.
//  - Forgot PIN: only for registered shops, max 3 per 30 days.
//  - Sign-up:    only for numbers not yet registered, max 3 OTPs per day.
const OTP_LIMITS = {
  reset: { max: 3, windowMs: 30 * 24 * 60 * 60 * 1000,
    msg: "PIN reset limit reached (3 times in 30 days). Please contact support on WhatsApp." },
  register: { max: 3, windowMs: 24 * 60 * 60 * 1000,
    msg: "Too many OTP attempts for this number today. Please try again tomorrow." },
};

exports.checkOtpAllowed = onCall(async (request) => {
  const phone = String(request.data?.phone || "");
  const purpose = String(request.data?.purpose || "");
  if (!isPhone(phone) || !/^[6-9]/.test(phone)) throw new HttpsError("invalid-argument", "Please enter a valid 10-digit mobile number.");
  const limit = OTP_LIMITS[purpose];
  if (!limit) throw new HttpsError("invalid-argument", "Invalid request.");

  const db = admin.firestore();
  const registered = (await db.collection("companies").doc(phone).get()).exists;
  if (purpose === "reset" && !registered) {
    throw new HttpsError("not-found", "No shop is registered with this mobile number.");
  }
  if (purpose === "register" && registered) {
    throw new HttpsError("already-exists", "This mobile number is already registered. Please log in or use Forgot PIN.");
  }

  const ref = db.collection("otp_guard").doc(`${purpose}_${phone}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const recent = ((snap.exists && snap.data().sentAt) || []).filter((t) => now - t < limit.windowMs);
    if (recent.length >= limit.max) throw new HttpsError("resource-exhausted", limit.msg);
    recent.push(now);
    tx.set(ref, { sentAt: recent });
  });
  return { ok: true };
});

// New shop sign-up (after phone OTP). Creates the shop, Main Branch and the PIN login
// in Supabase (new database) and, until all pages are moved, in Firestore too.
exports.registerOwner = onCall({ secrets: [supabaseServiceKey] }, async (request) => {
  const m = /^\+91(\d{10})$/.exec(request.auth?.token?.phone_number || "");
  if (!m) throw new HttpsError("unauthenticated", "Please verify your mobile number with OTP first.");
  const shop = m[1];
  const bizName = String(request.data?.bizName || "").trim().toUpperCase();
  const email = String(request.data?.email || "").trim().toLowerCase();
  const pin = String(request.data?.pin || "");
  if (bizName.length < 2 || bizName.length > 100) throw new HttpsError("invalid-argument", "Please enter your business name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpsError("invalid-argument", "Please enter a valid email address.");
  if (!isPin(pin)) throw new HttpsError("invalid-argument", "PIN must be exactly 6 digits.");

  const db = admin.firestore();
  const shopRef = db.collection("companies").doc(shop);
  if ((await shopRef.get()).exists) {
    throw new HttpsError("already-exists", "This mobile number is already registered. Please log in or use Forgot PIN.");
  }

  const pricing = (await db.collection("settings").doc("pricing").get()).data() || {};
  const trialDays = parseInt(pricing.trialDays || 0, 10);
  const now = new Date();
  const trialEndsAt = trialDays > 0 ? new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000).toISOString() : null;
  const paymentStatus = trialDays > 0 ? "TRIAL" : "UNPAID";

  // 1. The owner's login (PIN = password). Safe to repeat if a later step fails.
  const ownerUid = await setOwnerLogin(shop, pin, request.auth.uid);

  // 2. Supabase: shop + Main Branch + link both logins (email login and phone-OTP login).
  try {
    await supabaseRpc("server_register_company", {
      p_owner_phone: shop,
      p_business_name: bizName,
      p_email: email,
      p_payment_status: paymentStatus,
      p_trial_ends_at: trialEndsAt,
      p_firebase_uids: [ownerUid, request.auth.uid],
    });
  } catch (e) {
    console.error("Supabase sign-up failed", shop, e.message);
    if ((e.supabaseBody || "").includes("companies_email_key")) {
      throw new HttpsError("already-exists", "This email is already used by another shop. Please use a different email.");
    }
    throw new HttpsError("unavailable", "Could not save your shop right now. Please try again in a minute.");
  }

  // 3. Firestore (still used by the other pages until they move to Supabase).
  const company = {
    businessName: bizName,
    emailId: email,
    ownerPhone: shop,
    status: "ACTIVE",
    paymentStatus,
    registeredAt: now.toISOString(),
  };
  if (trialEndsAt) { company.trialEndsAt = trialEndsAt; company.licenseEndsAt = trialEndsAt; }
  try {
    await shopRef.create(company); // fails if the shop exists
  } catch (e) {
    throw new HttpsError("already-exists", "This mobile number is already registered. Please log in or use Forgot PIN.");
  }
  await shopRef.collection("branches").doc("branch_01").set({
    branchName: "Main Branch", branchId: "branch_01", createdAt: now.toISOString(), status: "active",
  });
  return { ok: true };
});

// Forgot PIN (after phone OTP): sets a new PIN.
exports.resetOwnerPin = onCall(async (request) => {
  const m = /^\+91(\d{10})$/.exec(request.auth?.token?.phone_number || "");
  if (!m) throw new HttpsError("unauthenticated", "Please verify your mobile number with OTP first.");
  const shop = m[1];
  const pin = String(request.data?.newPin || "");
  if (!isPin(pin)) throw new HttpsError("invalid-argument", "PIN must be exactly 6 digits.");
  const shopDoc = await admin.firestore().collection("companies").doc(shop).get();
  if (!shopDoc.exists) throw new HttpsError("not-found", "No shop is registered with this mobile number.");
  await setOwnerLogin(shop, pin, request.auth.uid);
  return { ok: true };
});

// One-time upgrade of shops created before this change (PIN was kept in the database).
exports.upgradeOwnerLogin = onCall(async (request) => {
  const shop = String(request.data?.phone || "");
  const pin = String(request.data?.pin || "");
  if (!isPhone(shop) || !isPin(pin)) throw new HttpsError("invalid-argument", "Enter your 10-digit mobile number and 6-digit PIN.");
  await guardAttempt(`owner_${shop}`, async () => {
    const doc = await admin.firestore().collection("companies").doc(shop).get();
    return doc.exists && typeof doc.data().securePin === "string" && doc.data().securePin === pin;
  });
  await setOwnerLogin(shop, pin);
  return { ok: true };
});

// One-time upgrade for staff created before this change.
exports.upgradeStaffLogin = onCall(async (request) => {
  const shop = String(request.data?.shopPhone || "");
  const staffPhone = String(request.data?.staffPhone || "");
  const pin = String(request.data?.pin || "");
  if (!isPhone(shop) || !isPhone(staffPhone) || !isPin(pin)) {
    throw new HttpsError("invalid-argument", "Enter both 10-digit mobile numbers and your 6-digit PIN.");
  }
  let staffDoc = null;
  await guardAttempt(`staff_${shop}_${staffPhone}`, async () => {
    const snap = await admin.firestore().collection("companies").doc(shop).collection("staff")
      .where("phone", "==", staffPhone).limit(1).get();
    if (snap.empty) return false;
    staffDoc = snap.docs[0];
    return typeof staffDoc.data().securePin === "string" && staffDoc.data().securePin === pin;
  });
  if (staffDoc.data().status !== "Active") {
    throw new HttpsError("permission-denied", "Your account has been deactivated. Please contact the owner.");
  }
  await setStaffLogin(shop, staffDoc.id, staffDoc.data(), pin);
  return { ok: true };
});

// Owner creates a new PIN for a staff member (also creates their login).
// The PIN is returned once so the owner can send it; it is not stored.
exports.setStaffPin = onCall(async (request) => {
  const shop = ownerShopFromAuth(request.auth);
  if (!shop) throw new HttpsError("permission-denied", "Only the shop owner can do this.");
  const staffId = String(request.data?.staffId || "");
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(staffId)) throw new HttpsError("invalid-argument", "Invalid staff.");
  const doc = await admin.firestore().collection("companies").doc(shop).collection("staff").doc(staffId).get();
  if (!doc.exists) throw new HttpsError("not-found", "Staff not found.");
  if (!isPhone(doc.data().phone)) throw new HttpsError("invalid-argument", "Staff mobile number is not valid.");
  const pin = newPin();
  try {
    await setStaffLogin(shop, staffId, doc.data(), pin);
  } catch (e) {
    if (e.code === "auth/email-already-exists") {
      throw new HttpsError("already-exists", "Another staff member in your shop already uses this mobile number.");
    }
    throw e;
  }
  return { pin };
});

// Owner changed a staff member (terminated, reactivated, new phone, removed):
// update their login to match.
exports.syncStaffLogin = onCall(async (request) => {
  const shop = ownerShopFromAuth(request.auth);
  if (!shop) throw new HttpsError("permission-denied", "Only the shop owner can do this.");
  const staffId = String(request.data?.staffId || "");
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(staffId)) throw new HttpsError("invalid-argument", "Invalid staff.");
  const doc = await admin.firestore().collection("companies").doc(shop).collection("staff").doc(staffId).get();
  if (!doc.exists) {
    await admin.auth().deleteUser(staffUid(shop, staffId)).catch(() => {});
    return { ok: true };
  }
  await setStaffLogin(shop, staffId, doc.data(), null);
  return { ok: true };
});

// --- 2. AI BILL EXTRACT FUNCTION ---
exports.extractBill = onCall({ secrets: [geminiApiKey] }, async (request) => {
    // Only logged-in shops may use (and spend money on) the AI scanner.
    if (!shopPhoneFromAuth(request.auth)) {
        throw new HttpsError('unauthenticated', 'Please log in to scan bills.');
    }
    try {
        const data = request.data;
        const base64Image = data.image;
        const mimeType = data.mimeType;
        
        const apiKey = geminiApiKey.value();

        if (!base64Image || !mimeType) {
            throw new Error('Data is missing from the request.');
        }

        const aiPrompt = `You are an expert universal OCR and retail accounting AI. Analyze this supplier invoice data.
CRITICAL RULES:
1. STRICT SERIAL ORDER: Extract all items in exact top-to-bottom serial order.
2. DISCREPANCY RE-CHECK: Verify your calculated sum against the printed Grand Total on the bill.
3. BASE COST: Output "costPer" as the cost EXCLUDING GST. Adjust for free quantities.
4. CONTINUOUS BATCHING FOR LONG BILLS: If the invoice has more than 25 items, you MUST extract every single item, but split your output into manageable JSON batches (max 25 items per batch) within a single continuous response.
5. FORMATTING: Do NOT stop and wait for me to ask for the next part. Output all batches immediately one after another. Separate each JSON block with a bold text heading OUTSIDE the code block (e.g., ### Batch 1, ### Batch 2). Every JSON batch must independently include the "supplier" and "billInfo" objects.
6. DATE FORMAT: The "billDate" MUST be formatted exactly as YYYY-MM-DD.

Return the data matching this schema, wrapped in standard markdown JSON code blocks (\`\`\`json ... \`\`\`):
{
    "supplier": { "name": "STRING", "gst": "STRING", "phone": "STRING", "state": "STRING" },
    "billInfo": { "billNum": "STRING", "billDate": "YYYY-MM-DD", "printedGrandTotal": 0 },
    "items": [
        { "sNo": 1, "name": "STRING", "qty": 0, "unit": "STRING", "costPer": 0, "mrp": 0, "batch": "STRING", "expiry": "STRING", "gstRate": 0, "hsn": "STRING", "total": 0 }
    ]
}`;

        let parts = [{ text: aiPrompt }];

        // If it's a PDF upload, decode the text payload. If it's a photo, pass it as image inline_data.
        if (mimeType === 'text/plain') {
            const decodedText = Buffer.from(base64Image, 'base64').toString('utf-8');
            parts.push({ text: "Here is the raw text extracted from the PDF invoice:\n\n" + decodedText });
        } else {
            parts.push({ inline_data: { mime_type: mimeType, data: base64Image } });
        }

        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ parts: parts }],
                generationConfig: { 
                    response_mime_type: "application/json",
                    maxOutputTokens: 8192 // Ensures the AI breathes through the whole list
                }
            })
        });

        const aiResult = await response.json();
        
        if (!response.ok) {
            console.error("Gemini API Rejected:", aiResult);
            throw new Error(aiResult.error?.message || "Gemini API rejected the request.");
        }

        let jsonText = aiResult.candidates[0].content.parts[0].text;
        
        try {
            // Backend Self-Healing JSON logic
            let cleanText = jsonText.replace(/```json/gi, '').replace(/```/g, '').trim();
            const firstBrace = cleanText.indexOf('{');
            const lastBrace = cleanText.lastIndexOf('}');
            
            if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
                cleanText = cleanText.substring(firstBrace, lastBrace + 1);
            }
            
            cleanText = cleanText.replace(/,\s*([\]}])/g, '$1'); 

            return JSON.parse(cleanText);
            
        } catch (parseError) {
            console.error("JSON Parsing Error. Truncated Text:", jsonText);
            throw new Error("This PDF was incredibly massive. The AI hit its maximum 8,192 token limit. Please select 'Option 2: Paper Bill Photo' and copy-paste the prompt to process it in smaller batches.");
        }

    } catch (error) {
        console.error("Backend Extraction error:", error);
        throw new HttpsError('internal', error.message.replace("Failed: ", ""));
    }
});
