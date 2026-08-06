const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const Razorpay = require("razorpay");
const admin = require("firebase-admin");
const crypto = require("crypto");
const { DocumentProcessorServiceClient } = require('@google-cloud/documentai').v1;

const docaiClient = new DocumentProcessorServiceClient();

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


// --- 2. DOCUMENT AI BILL EXTRACT FUNCTION ---
exports.extractBill = onCall(async (request) => {
    try {
        const data = request.data;
        const base64Image = data.image;
        const mimeType = data.mimeType || 'application/pdf';
        
        if (!base64Image) throw new Error('Document image data is missing from the request.');

        const projectId = "business-saarthi";
        const location = "us";
        const processorId = "9726b3ba165433e0";
        const name = `projects/${projectId}/locations/${location}/processors/${processorId}`;

        const [result] = await docaiClient.processDocument({
            name,
            rawDocument: { content: base64Image, mimeType: mimeType },
        });

        let finalOutput = {
            supplier: { name: "", gst: "", phone: "", state: "" },
            billInfo: { billNum: "", billDate: "", printedSubtotal: 0, printedTotalTax: 0, printedGrandTotal: 0 },
            items: []
        };

        for (const entity of result.document.entities) {
            const type = entity.type;
            const text = entity.mentionText || "";

            if (type === "supplier_name") finalOutput.supplier.name = text;
            if (type === "supplier_tax_id") finalOutput.supplier.gst = text;
            if (type === "supplier_phone") finalOutput.supplier.phone = text;
            if (type === "invoice_id") finalOutput.billInfo.billNum = text;
            if (type === "invoice_date" && entity.normalizedValue) {
                finalOutput.billInfo.billDate = entity.normalizedValue.text;
            }
            if (type === "net_amount") finalOutput.billInfo.printedSubtotal = parseFloat(text.replace(/[^0-9.]/g, '')) || 0;
            if (type === "total_tax_amount") finalOutput.billInfo.printedTotalTax = parseFloat(text.replace(/[^0-9.]/g, '')) || 0;
            if (type === "total_amount") finalOutput.billInfo.printedGrandTotal = parseFloat(text.replace(/[^0-9.]/g, '')) || 0;

            if (type === "line_item" && entity.properties) {
                let itemData = { name: "", qty: 1, unit: "PCS", costPer: 0, mrp: 0, batch: null, expiry: null, gstRate: 0, hsn: "", total: 0 };
                for (const prop of entity.properties) {
                    const pType = prop.type;
                    const pText = prop.mentionText || "";

                    if (pType === "line_item/description") {
                        itemData.name = pText;
                        const expMatch = pText.match(/\b(0[1-9]|1[0-2])\/?([2-9][0-9]{3}|[2-9][0-9])\b/);
                        if (expMatch) itemData.expiry = expMatch[0];
                    }
                    if (pType === "line_item/quantity") itemData.qty = parseFloat(pText) || 1;
                    if (pType === "line_item/unit") itemData.unit = pText.toUpperCase();
                    if (pType === "line_item/unit_price") itemData.costPer = parseFloat(pText.replace(/[^0-9.]/g, '')) || 0;
                    if (pType === "line_item/amount") itemData.total = parseFloat(pText.replace(/[^0-9.]/g, '')) || 0;
                    if (pType === "line_item/product_code") itemData.hsn = pText; 
                }
                finalOutput.items.push(itemData);
            }
        }
        return finalOutput;
    } catch (error) {
        console.error("Document AI Extraction error:", error);
        throw new HttpsError('internal', "Failed: " + error.message);
    }
});
