const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const Razorpay = require("razorpay");
const admin = require("firebase-admin");
const crypto = require("crypto");

if (!admin.apps.length) {
  admin.initializeApp();
}

// --- RAZORPAY CONFIG ---
const razorpay = new Razorpay({
  key_id: "rzp_live_TLKHX2HgdtONj9",
  key_secret: "OEttx4UQdqk4rVwNUyhqFnGb",
});

// --- 1. RENT ORDER FUNCTION (UNIVERSAL FALLBACK + SHOP-SPECIFIC DISCOUNT OVERRIDE) ---
exports.createRentOrder = onRequest({ cors: true }, async (req, res) => {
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
    };

    const order = await razorpay.orders.create(options);
    res.status(200).send(order);
  } catch (error) {
    console.error("Razorpay Error:", error);
    res.status(500).send({ error: "Failed to create order", details: error.message });
  }
});

// --- 1.5. RAZORPAY WEBHOOK (100% SECURED) ---
exports.razorpayWebhook = onRequest({ cors: true }, async (req, res) => {
  try {
    // This MUST exactly match the secret typed in the Razorpay Dashboard
    const secret = "8262897555Ps$"; 
    const signature = req.headers["x-razorpay-signature"];

    // 1. Verify the signature to prevent hackers from faking payments
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(JSON.stringify(req.body))
      .digest("hex");

    if (expectedSignature !== signature) {
      console.error("HACK ATTEMPT BLOCK: Invalid Webhook Signature");
      return res.status(400).send("Invalid signature");
    }

    // 2. Process the verified payment
    if (req.body.event === "payment.captured") {
      const payment = req.body.payload.payment.entity;
      const phone = payment.notes?.phone;
      const planType = payment.notes?.planType;
      const amountPaid = payment.amount / 100;

      if (phone) {
         const now = new Date();
         const daysToAdd = planType === 'annual' ? 365 : 30;
         const paymentStatusStr = planType === 'annual' ? "PAID_ANNUAL" : "PAID_MONTHLY";
         const tierStr = planType === 'annual' ? "Annual Subscription" : "Monthly Subscription";
         
         const doc = await admin.firestore().collection('companies').doc(phone).get();
         let baseDate = now;
         if (doc.exists && doc.data().licenseEndsAt) {
             const currentExpiry = new Date(doc.data().licenseEndsAt);
             if (currentExpiry > now) {
                 baseDate = currentExpiry;
             }
         }
         
         const newExpiry = new Date(baseDate.getTime() + (daysToAdd * 24 * 60 * 60 * 1000)).toISOString();

         await admin.firestore().collection('companies').doc(phone).update({
            paymentStatus: paymentStatusStr,
            status: "ACTIVE",
            customFeeAmount: amountPaid,
            subscriptionTier: tierStr,
            licenseEndsAt: newExpiry,
            trialEndsAt: newExpiry,
            lockReason: admin.firestore.FieldValue.delete()
         });
      }
    }
    res.status(200).send("OK");
  } catch (error) {
    console.error("Webhook Error:", error);
    res.status(500).send("Error processing webhook");
  }
});


// --- 2. AI BILL EXTRACT FUNCTION ---
exports.extractBill = onCall(async (request) => {
    try {
        const data = request.data;
        const base64Image = data.image;
        const mimeType = data.mimeType;
        
        const apiKey = "AQ.Ab8RN6KlOyoyiT1gxA-zvFoB8x_AlPM2iF25kqCiShNEL6guiQ"; 

        if (!base64Image || !mimeType) {
            throw new Error('Image data is missing from the request.');
        }

        const aiPrompt = `You are an expert universal OCR and retail accounting AI. Analyze this supplier invoice image or handwritten stock intake form. Different wholesalers use completely different layouts, column headers, and abbreviations.

CRITICAL RULES:
1. Strictly use "Billed Qty" (ignore Shipped or Alt Qty).
2. For the "unit", look for unit abbreviations (e.g., kg, gm, pcs, pkt, box, tin, bag, btl, jar). If an item is sold by weight or packet, extract that exact unit text. Never blindly assume PCS.
3. COST PRICE EXCLUDING TAX: Check if the printed rate includes GST. Always output "costPer" as the BASE COST (Excluding GST). If the rate on the bill includes GST, you must mathematically remove the tax component to calculate the base costPer.
4. Extract the "MRP" (Maximum Retail Price) if it is printed anywhere on the row. If not found, output 0.
5. BATCH & EXPIRY: Look for item-level batch numbers, lot numbers, or expiry dates (often formatted as MM/YY, MM/YYYY, or DD/MM/YYYY) on each line row. If present, extract them as strings. If not found, output null or "".

Extract the details into this exact JSON structure. Do NOT include any markdown, backticks, or extra text. Return ONLY the JSON object.

{
    "supplier": { "name": "Extract business name", "gst": "Extract 15-digit GSTIN if present", "phone": "Extract phone if present", "state": "Extract state name" },
    "billInfo": { "billNum": "Extract invoice number", "billDate": "YYYY-MM-DD" },
    "items": [
        { 
            "name": "Extract item name", 
            "qty": number, 
            "unit": "Extract unit or packaging text", 
            "costPer": number, 
            "mrp": number,
            "batch": "Extract batch number if present or null",
            "expiry": "Extract expiry date if present or null",
            "gstRate": number, 
            "hsn": "string", 
            "total": number,
            "department": "",
            "category": ""
        }
    ]
}`;

      const requestPayload = {
            contents: [{
                parts: [
                    { text: aiPrompt },
                    { inline_data: { mime_type: mimeType, data: base64Image } }
                ]
            }],
            generationConfig: { response_mime_type: "application/json" }
        };

        let response;
        let aiResult;
        let retries = 3;
        let delay = 2000; // Start with a 2-second wait

        for (let i = 0; i <= retries; i++) {
            response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestPayload)
            });

            aiResult = await response.json();

            // Success! Break out of the retry loop
            if (response.ok) break;

            // If Gemini is busy (429 Rate Limit) or temporarily down (5xx), wait and retry
            if (response.status === 429 || response.status >= 500) {
                if (i === retries) {
                    console.error("Gemini API Rejected after retries:", aiResult);
                    throw new Error(aiResult.error?.message || "Gemini API is currently overloaded. Please try again in a moment.");
                }
                console.warn(`Gemini API busy (Status: ${response.status}). Retrying in ${delay}ms... (Attempt ${i + 1}/${retries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                delay *= 2; // Double wait time (2s -> 4s -> 8s)
            } else {
                // Non-retriable error (e.g., 400 Bad Request, 401 Unauthorized)
                console.error("Gemini API Error:", aiResult);
                throw new Error(aiResult.error?.message || "Gemini API rejected the request.");
            }
        }

        let jsonText = aiResult.candidates[0].content.parts[0].text;
        jsonText = jsonText.replace(/```json/g, '').replace(/```/g, '').trim();

        return JSON.parse(jsonText);

    } catch (error) {
        console.error("Backend Extraction error:", error);
        throw new HttpsError('internal', "Failed: " + error.message);
    }
});
