const { onRequest } = require("firebase-functions/v2/https");
const functions = require("firebase-functions");
const Razorpay = require("razorpay");

// Corrected keys from your spreadsheet (No spaces or newlines)
const razorpay = new Razorpay({
  key_id: "rzp_test_SWvXVaTqZIFGII",
  key_secret: "EuCW7n3LIpgs7ZS6hrPjeCAp",
});

// 1. Existing Razorpay Rent Order Function
exports.createRentOrder = onRequest({ cors: true }, async (req, res) => {
  // Respond to Preflight (handshake)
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
    const options = {
      amount: (req.body.amount || 500) * 100, // Converts 500 INR to 50000 paise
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

// 2. New Secure AI Bill Scanner Function (Gemini 1.5 Flash)
exports.extractBill = functions.runWith({ secrets: ["GEMINI_API_KEY"] }).https.onCall(async (data, context) => {
    // Security Check: Only logged-in users can trigger the AI
    if (!context.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Only logged-in staff can scan bills.');
    }

    const base64Image = data.image;
    const mimeType = data.mimeType;
    const apiKey = process.env.GEMINI_API_KEY; // Safely pulled from Secret Manager

    if (!base64Image || !mimeType) {
        throw new functions.https.HttpsError('invalid-argument', 'Image data is missing.');
    }

    const aiPrompt = `You are an expert OCR and retail accounting AI. Analyze this supplier invoice image.
Extract the details into this exact JSON structure. Do NOT include any markdown, backticks, or extra text. Return ONLY the JSON object.
Ignore "Shipped Qty" or "Alt Qty" if present, strictly use "Billed Qty". 
Calculate costPer if it is missing but total and qty are present.

{
    "supplier": { "name": "Extract business name", "gst": "Extract 15-digit GSTIN if present", "phone": "Extract phone if present", "state": "Extract state name" },
    "billInfo": { "billNum": "Extract invoice number", "billDate": "YYYY-MM-DD" },
    "items": [
        { "name": "Exact item name", "qty": number, "costPer": number, "gstRate": number, "hsn": "string", "total": number }
    ]
}`;

    try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{
                    parts: [
                        { text: aiPrompt },
                        { inline_data: { mime_type: mimeType, data: base64Image } }
                    ]
                }],
                generationConfig: { response_mime_type: "application/json" }
            })
        });

        const aiResult = await response.json();
        if (!response.ok) throw new Error(aiResult.error?.message || "AI Extraction Failed");

        const jsonText = aiResult.candidates[0].content.parts[0].text;
        return JSON.parse(jsonText);

    } catch (error) {
        console.error("Extraction error:", error);
        throw new functions.https.HttpsError('internal', error.message);
    }
});
