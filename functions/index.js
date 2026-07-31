const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const Razorpay = require("razorpay");

// --- RAZORPAY CONFIG ---
const razorpay = new Razorpay({
  key_id: "rzp_test_SWvXVaTqZIFGII",
  key_secret: "EuCW7n3LIpgs7ZS6hrPjeCAp",
});

// --- 1. RENT ORDER FUNCTION ---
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
    const options = {
      amount: (req.body.amount || 500) * 100, 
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

// --- 2. AI BILL EXTRACT FUNCTION ---
exports.extractBill = onCall(async (request) => {
    try {
        const data = request.data;
        const base64Image = data.image;
        const mimeType = data.mimeType;
        
        const apiKey = "AIzaSyDISD49PETgSqatyTQ8fS2DdMoDfc5kH4Y"; 

        if (!base64Image || !mimeType) {
            throw new Error('Image data is missing from the request.');
        }

        const aiPrompt = `You are an expert universal OCR and retail accounting AI. Analyze this supplier invoice image. Different wholesalers use completely different layouts, column headers, and abbreviations.

Dynamically locate the table headers and parse the rows accurately regardless of layout differences.

Extract the details into this exact JSON structure. Do NOT include any markdown, backticks, or extra text. Return ONLY the JSON object.
- Strictly use "Billed Qty" (ignore Shipped or Alt Qty).
- For the "unit", look for a unit specification in a "per" column, next to the rate, or embedded inside the item description (e.g., kg, gm, PCS, TIN, BOX, BAG, PKT). If no unit text or abbreviation can be found anywhere for that item, leave the unit field as an empty string "". Never blindly assume PCS for items like spices or loose goods.
- Calculate costPer if it is missing but total and qty are present.

{
    "supplier": { "name": "Extract business name", "gst": "Extract 15-digit GSTIN if present", "phone": "Extract phone if present", "state": "Extract state name" },
    "billInfo": { "billNum": "Extract invoice number", "billDate": "YYYY-MM-DD" },
    "items": [
        { "name": "Exact item name", "qty": number, "unit": "Extract unit or abbreviation if present, else empty string", "costPer": number, "gstRate": number, "hsn": "string", "total": number }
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
                generationConfig: { response_mime_type: "application/json" }
            })
        });

        const aiResult = await response.json();
        
        if (!response.ok) {
            console.error("Gemini API Rejected:", aiResult);
            throw new Error(aiResult.error?.message || "Gemini API rejected the request.");
        }

        let jsonText = aiResult.candidates[0].content.parts[0].text;
        
        jsonText = jsonText.replace(/```json/g, '').replace(/```/g, '').trim();

        return JSON.parse(jsonText);

    } catch (error) {
        console.error("Backend Extraction error:", error);
        throw new HttpsError('internal', "Failed: " + error.message);
    }
});
