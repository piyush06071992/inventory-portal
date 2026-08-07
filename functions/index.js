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

        const aiPrompt = `You are an expert universal OCR and retail accounting AI. Analyze this supplier invoice image.

CRITICAL RULES TO PREVENT CRASHES:
1. SANITIZE ALL TEXT: You MUST NOT use raw unescaped quotation marks (") or newlines inside any text fields (like item names). If a product is "12 inch", write it as 12 inch, not 12".
2. NO MARKDOWN: Output ONLY raw JSON. Do not include \`\`\`json or \`\`\`.
3. STRICT SERIAL ORDER & S.NO: Extract all items in exact top-to-bottom serial order. Include "sNo".
4. DISCREPANCY RE-CHECK: Cross-check your calculated sum against the printed Grand Total on the bill.
5. COST PRICE EXCLUDING TAX: Output "costPer" as the BASE COST (Excluding GST).

Extract the details into this exact JSON structure:
{
    "supplier": { 
        "name": "Extract business name", 
        "gst": "Extract 15-digit GSTIN", 
        "phone": "Extract phone", 
        "state": "Extract state" 
    },
    "billInfo": { 
        "billNum": "Extract invoice number", 
        "billDate": "YYYY-MM-DD",
        "printedGrandTotal": 0
    },
    "items": [
        { 
            "sNo": 1,
            "name": "Extract item name", 
            "qty": 0, 
            "unit": "Extract unit", 
            "costPer": 0, 
            "mrp": 0,
            "batch": "Extract batch number",
            "expiry": "Extract expiry date",
            "gstRate": 0, 
            "hsn": "string", 
            "total": 0,
            "department": "",
            "category": ""
        }
    ]
}`;

        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{
                    parts: [
                        { text: aiPrompt },
                        { inline_data: { mime_type: mimeType, data: base64Image } }
                    ]
                }],
                generationConfig: { 
                    response_mime_type: "application/json",
                    maxOutputTokens: 8192 
                }
            })
        });

        const aiResult = await response.json();
        
        if (!response.ok) {
            console.error("Gemini API Rejected:", aiResult);
            throw new Error(aiResult.error?.message || "Gemini API rejected the image. Try taking a clearer photo.");
        }

        let jsonText = aiResult.candidates[0].content.parts[0].text;

        // Aggressive JSON Cleanup to prevent "Unterminated String" errors
        jsonText = jsonText.replace(/```json/g, '').replace(/```/g, '').trim();
        // This strips hidden control characters and raw newlines that break JSON parsing
        jsonText = jsonText.replace(/[\u0000-\u001F]/g, ""); 

        try {
            return JSON.parse(jsonText);
        } catch (parseError) {
            console.error("CRITICAL JSON PARSE ERROR. RAW OUTPUT:", jsonText);
            throw new Error("AI returned improperly formatted text (likely an unescaped quote). Please retake the photo and try again.");
        }

    } catch (error) {
        console.error("Backend Extraction error:", error);
        throw new HttpsError('internal', "Failed: " + error.message);
    }
});
