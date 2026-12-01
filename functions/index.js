const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const Razorpay = require("razorpay");
const admin = require("firebase-admin");
const crypto = require("crypto");
const { FieldValue } = require("firebase-admin/firestore");

// Secrets are stored in Google Cloud Secret Manager, not in GitHub source code.
const razorpayKeyId = defineSecret("RAZORPAY_KEY_ID");
const razorpayKeySecret = defineSecret("RAZORPAY_KEY_SECRET");
const razorpayWebhookSecretOld = defineSecret("RAZORPAY_WEBHOOK_SECRET_OLD");
const razorpayWebhookSecretNew = defineSecret("RAZORPAY_WEBHOOK_SECRET_NEW");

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

// --- 1.6. UPI PAYMENT PROOF (7-DAY GRACE PERIOD, ONCE PER 30 DAYS) ---
// Replaces the old browser-side update, which let any shop extend its own licence.
exports.submitPaymentProof = onCall(async (request) => {
  const phone = shopPhoneFromAuth(request.auth);
  if (!phone) throw new HttpsError('unauthenticated', 'Please log in again.');

  const utr = String(request.data?.utr || "").trim();
  const screenshot = String(request.data?.screenshot || "");
  if (utr.length < 6 || utr.length > 40) throw new HttpsError('invalid-argument', 'Please enter a valid UTR number.');
  if (!screenshot.startsWith("data:image/")) throw new HttpsError('invalid-argument', 'Please upload your payment screenshot.');
  if (screenshot.length > 900000) throw new HttpsError('invalid-argument', 'Screenshot is too large. Please upload a smaller image.');

  const companyRef = admin.firestore().collection('companies').doc(phone);
  return admin.firestore().runTransaction(async (tx) => {
    const doc = await tx.get(companyRef);
    if (!doc.exists) throw new HttpsError('not-found', 'Shop not found.');
    const data = doc.data();
    const now = new Date();

    if (data.paymentStatus === "PENDING_VERIFICATION") {
      throw new HttpsError('already-exists', 'Your payment proof is already waiting for verification.');
    }
    if (data.utrSubmittedAt && (now - new Date(data.utrSubmittedAt)) < 30 * 24 * 60 * 60 * 1000) {
      throw new HttpsError('resource-exhausted', 'Payment proof was already submitted in the last 30 days. Please contact support.');
    }

    const grace = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const current = data.licenseEndsAt ? new Date(data.licenseEndsAt) : null;
    const newEnd = (current && current > grace) ? current : grace;

    tx.update(companyRef, {
      paymentStatus: "PENDING_VERIFICATION",
      pendingUtr: utr,
      paymentScreenshot: screenshot,
      utrSubmittedAt: now.toISOString(),
      licenseEndsAt: newEnd.toISOString(),
      trialEndsAt: newEnd.toISOString()
    });
    return { graceUntil: newEnd.toISOString() };
  });
});

// --- 2. AI BILL EXTRACT FUNCTION ---
exports.extractBill = onCall(async (request) => {
    // Only logged-in shops may use (and spend money on) the AI scanner.
    if (!shopPhoneFromAuth(request.auth)) {
        throw new HttpsError('unauthenticated', 'Please log in to scan bills.');
    }
    try {
        const data = request.data;
        const base64Image = data.image;
        const mimeType = data.mimeType;
        
        const apiKey = "AQ.Ab8RN6Lz-U2Eve0aTtlVN5i2beoFPvfUeE15VGS-5PlAfUKseA";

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
