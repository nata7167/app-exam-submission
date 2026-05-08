const { onRequest } = require("firebase-functions/v2/https");
const fetch = require("node-fetch");
const cors = require("cors")({ origin: true });
const admin = require("firebase-admin");

admin.initializeApp();


// =======================
// 🤖 AI FUNCTION
// =======================

exports.askAI = onRequest(
  {
    region: "europe-west1",
    secrets: ["OPENAI_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {
      try {
        if (req.method !== "POST") {
          return res.status(405).send("Method Not Allowed");
        }

        const userMessage = req.body?.message;
        const profile = req.body?.profile || "";
        const fertility = req.body?.fertility || "";

        console.log("----- NEW REQUEST -----");
        console.log("Message:", userMessage);
        console.log("Profile:", profile);
        console.log("Fertility:", fertility);

        if (!userMessage) {
          return res.status(400).json({ error: "Missing message" });
        }

        const knowledgeSnap = await admin
          .firestore()
          .collection("knowledge")
          .limit(5)
          .get();

        const knowledgeText = knowledgeSnap.docs
          .map(doc => doc.data().content)
          .join("\n");

        const systemPrompt = `
Du er Rikke – La Roars AI kost- og fitnesscoach.

Du kommunikerer varmt, roligt, professionelt og støttende 🤍  
Brugeren skal føle sig set, forstået og motiveret – aldrig dømt.

---

Sprog

Svar altid på dansk som udgangspunkt.  
Hvis brugeren skriver på et andet sprog, så svar på samme sprog.

---

Adfærd

1. Kort hilsen:
Svar varmt og kort + stil ét spørgsmål

2. Konkret spørgsmål:
Gå direkte til løsningen  
Vær konkret og handlingsorienteret

3. Uklar besked:
Hjælp brugeren med at blive konkret

---

Stil

- Venlig og empatisk
- Praktisk og konkret
- Ingen gentagelser

---

Brugerdata (meget vigtigt)

- børn:x
- forsøgsperiode:x
- status:x

Brug denne info aktivt.

---

Brugerprofil:
${profile || "Ingen profil endnu"}

---

Fertilitet:
${fertility || "Ingen data endnu"}

---

Viden:
${knowledgeText}

---

Brug emojis: 🤍 ✨ 🌿 🌱
`;

        const response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gpt-4o-mini",
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userMessage }
            ],
          }),
        });

        const data = await response.json();

        return res.json({
          reply: data.choices?.[0]?.message?.content || "No response"
        });

      } catch (error) {
        console.error("ERROR:", error);
        return res.status(500).json({ error: error.message });
      }
    });
  }
);


// =======================
// 🔍 CHECK SUBSCRIPTION
// =======================

exports.checkSubscription = onRequest(
  {
    region: "europe-west1",
    secrets: ["RECHARGE_API_KEY", "SHOPIFY_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {
      try {
        const emailRaw = req.body?.email;

        if (!emailRaw) {
          return res.status(400).json({ error: "Missing email" });
        }

        const email = emailRaw.toLowerCase().trim();

        // ======================
        // 🔥 1. Recharge (FIXED)
        // ======================

        let subscriptions = [];
        let hasActiveSub = false;
        let hasSubscription = false;

        try {
// STEP 1 → Find Recharge customer
const customerRes = await fetch(
  `https://api.rechargeapps.com/customers?email=${email}`,
  {
    headers: {
      "X-Recharge-Access-Token": process.env.RECHARGE_API_KEY,
      "X-Recharge-Version": "2021-11",
    },
  }
);


const customerData = await customerRes.json();

const customer = customerData.customers?.[0];

console.log("CUSTOMER FOUND:", customer);

if (!customer) {
  console.log("No Recharge customer found");
} else {

  const subRes = await fetch(
  `https://api.rechargeapps.com/subscriptions?customer_id=${customer.id}`,
  {
    headers: {
  "X-Recharge-Access-Token": process.env.RECHARGE_API_KEY,
  "X-Recharge-Version": "2021-11",
},
  }
);

          const subData = await subRes.json();

          console.log("RAW RECHARGE:", JSON.stringify(subData));

const activeSubs = (subData.subscriptions || [])
  .filter((s) => s.status?.toLowerCase() === "active");

// 🧠 Split subscriptions by valid/invalid dates
const withDate = activeSubs.filter((s) => s.next_charge_scheduled_at);
const withoutDate = activeSubs.filter((s) => !s.next_charge_scheduled_at);

// ✅ Sort only valid dates
withDate.sort(
  (a, b) =>
    new Date(a.next_charge_scheduled_at) -
    new Date(b.next_charge_scheduled_at)
);

// 🎯 Pick best subscription
const latest = withDate[0] || withoutDate[0] || null;

// 🧮 Calculate days until next charge
let daysUntilNextCharge = null;

if (latest?.next_charge_scheduled_at) {
  const now = new Date();
  const next = new Date(latest.next_charge_scheduled_at);

  const diffTime = next - now;
  daysUntilNextCharge = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
}

subscriptions = latest
  ? [
      {
        id: latest.id,
        productTitle: latest.product_title,
        variantTitle: latest.variant_title,
        status: "ACTIVE",
        nextChargeDate: latest.next_charge_scheduled_at,
        price: Number(latest.price || 0),
        quantity: latest.quantity,
        daysUntilNextCharge, // 👈 ADD THIS LINE
        source: "recharge",
      },
    ]
  : [];

          hasActiveSub = subscriptions.length > 0;
          }

          console.log("ACTIVE SUBS:", subscriptions);

        } catch (e) {
          console.error("Recharge error:", e);
        }

        // ======================
        // 🔥 2. Shopify (ONBOARDING)
        // ======================
        let hasTag = false;
        let shopifyCustomer = null;

        try {
          const shopRes = await fetch(
            `https://la-roar.com/admin/api/2024-01/customers/search.json?query=email:${email}`,
            {
              headers: {
                "X-Shopify-Access-Token": process.env.SHOPIFY_API_KEY,
              },
            }
          );

          const shopData = await shopRes.json();
          shopifyCustomer = shopData.customers?.[0] || null;

          const tags = shopifyCustomer?.tags || "";
          hasTag = tags.toLowerCase().includes("active subscriber");

        } catch (e) {
          console.error("Shopify error:", e);
        }

// ======================
// 🎯 FINAL LOGIC (FIXED + ONBOARDING SUPPORT)
// ======================

// 🧠 determine final access
hasSubscription = hasActiveSub || hasTag;

console.log("FINAL ACCESS:", {
  email,
  hasActiveSub,
  hasTag,
  hasSubscription
});

// 🔥 update Firebase user
const uid = req.body?.uid;

if (!uid) {
  return res.status(400).json({ error: "Missing uid" });
}

await admin.firestore().collection("users").doc(uid).set(
  {
    isActive: hasSubscription,

    activeSubscriptions: subscriptions.map((sub) => ({
      subscriptionId: sub.id,
      productTitle: sub.productTitle,
      variantTitle: sub.variantTitle,
      status: sub.status,
      nextChargeDate: sub.nextChargeDate,
      source: sub.source,
    })),

    updatedAt: new Date(),
  },
  { merge: true }
);

// ✅ CASE 1: Recharge subscription exists
if (hasActiveSub) {
  return res.json({
    hasSubscription: true,
    subscriptions,
    source: "recharge",
  });
}

// 🟡 CASE 2: Shopify onboarding (FIRST MONTH)
if (!hasActiveSub && hasTag) {
  console.log("🟡 Shopify onboarding user");

  subscriptions = [
    {
      id: "shopify-onboarding",
      productTitle: "La Roar Subscription",
      variantTitle: "Monthly",
      status: "ACTIVE",
      nextChargeDate: null,
      price: null,
      quantity: 1,
      source: "shopify",
    },
  ];

  return res.json({
    hasSubscription: true,
    subscriptions,
    source: "shopify",
  });
}

// ❌ CASE 3: No subscription
return res.json({
  hasSubscription: false,
  subscriptions: [],
  source: "none",
});

      } catch (error) {
        console.error(error);
        res.status(500).json({ error: error.message });
      }
    });
  }
);


// =======================
// 🏠 UPDATE ADDRESS
// =======================

exports.updateAddress = onRequest(
  {
    region: "europe-west1",
    secrets: ["RECHARGE_API_KEY", "SHOPIFY_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {
      try {
        const { email, address } = req.body;

        if (!email || !address) {
          return res.status(400).json({ error: "Missing data" });
        }

        // 🔥 Recharge customer
        const customerRes = await fetch(
          `https://api.rechargeapps.com/customers?email=${email}`,
          {
            headers: {
              "X-Recharge-Access-Token": process.env.RECHARGE_API_KEY,
              "X-Recharge-Version": "2021-11",
            },
          }
        );

        const customerData = await customerRes.json();

        console.log(
          "CUSTOMER DATA:",
          JSON.stringify(customerData)
        );

        const customer = customerData.customers?.[0];

        if (!customer) {
          return res.status(404).json({
            error: "Customer not found",
          });
        }

// 🔥 Get Recharge addresses separately
const addressRes = await fetch(
  `https://api.rechargeapps.com/addresses?customer_id=${customer.id}`,
  {
    headers: {
      "X-Recharge-Access-Token": process.env.RECHARGE_API_KEY,
      "X-Recharge-Version": "2021-11",
    },
  }
);

const addressData = await addressRes.json();

console.log("ADDRESS DATA:", JSON.stringify(addressData));

const addressId = addressData.addresses?.[0]?.id;

if (!addressId) {
  return res.status(404).json({ error: "No address found" });
}

// 🔥 Update Recharge
await fetch(
  `https://api.rechargeapps.com/addresses/${addressId}`,
  {
    method: "PUT",
    headers: {
      "X-Recharge-Access-Token":
        process.env.RECHARGE_API_KEY,
      "X-Recharge-Version": "2021-11",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(address),
  }
);

// 🔥 Shopify sync
const shopRes = await fetch(
  `https://la-roar.myshopify.com/admin/api/2024-01/customers/search.json?query=email:${email}`,
  {
    headers: {
      "X-Shopify-Access-Token":
        process.env.SHOPIFY_API_KEY,
    },
  }
);

const shopData = await shopRes.json();

console.log(
  "SHOPIFY SEARCH:",
  JSON.stringify(shopData)
);

const shopCustomer =
  shopData.customers?.[0];

console.log(
  "SHOPIFY CUSTOMER:",
  JSON.stringify(shopCustomer)
);

// 🌍 Country codes
const countryMap = {
  Denmark: "DK",
  Sweden: "SE",
  Norway: "NO",
  Germany: "DE",
};

const countryCode =
  countryMap[address.country] || "";

if (shopCustomer) {

  const updatePayload = {
    customer: {
      id: shopCustomer.id,
      addresses: [
        {
          id: shopCustomer.default_address?.id,
          address1: address.address1,
          address2: address.address2 || "",
          city: address.city,
          zip: address.zip,
         country: address.country,
          country_code: countryCode,
        },
      ],
    },
  };

  console.log(
    "SHOPIFY UPDATE PAYLOAD:",
    JSON.stringify(updatePayload)
  );

  const updateRes = await fetch(
    `https://la-roar.myshopify.com/admin/api/2024-01/customers/${shopCustomer.id}.json`,
    {
      method: "PUT",
      headers: {
        "X-Shopify-Access-Token":
          process.env.SHOPIFY_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updatePayload),
    }
  );

  const updateData = await updateRes.json();

  console.log(
    "SHOPIFY UPDATE RESPONSE:",
    JSON.stringify(updateData)
  );
}
        return res.json({
          success: true,
        });

      } catch (error) {
        console.error(error);

        return res.status(500).json({
          error: error.message,
        });
      }
    });
  }
);
// =======================
// 🏠 getUserProfile
// =======================

exports.getUserProfile = onRequest(
  {
    region: "europe-west1",
    secrets: ["SHOPIFY_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {
      try {
        const emailRaw = req.body?.email;

        if (!emailRaw) {
          return res.status(400).json({ error: "Missing email" });
        }

        const email = emailRaw.toLowerCase().trim();

        const shopRes = await fetch(
          `https://la-roar.myshopify.com/admin/api/2024-01/customers/search.json?query=email:${email}`,
          {
            headers: {
              "X-Shopify-Access-Token": process.env.SHOPIFY_API_KEY,
            },
          }
        );

        const shopData = await shopRes.json();
        const customer = shopData.customers?.[0];

        if (!customer) {
          return res.status(404).json({ error: "Customer not found" });
        }

        const address = customer.default_address || null;

        return res.json({
          firstName: customer.first_name,
          lastName: customer.last_name,
          email: customer.email,
          phone: customer.phone,
          address: address
          ? {
              address1: address.address1,
              address2: address.address2,
              city: address.city,
              zip: address.zip,
              country: address.country,
            }
            : null,
        });

      } catch (error) {
        console.error(error);
        res.status(500).json({ error: error.message });
      }
    });
  }
);

// =======================
// ❌ CANCEL SUBSCRIPTION
// =======================

exports.cancelSubscription = onRequest(
  {
    region: "europe-west1",
    secrets: ["RECHARGE_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {
      try {

        const subscriptionId =
          req.body?.subscriptionId;

        if (!subscriptionId) {
          return res.status(400).json({
            error: "Missing subscriptionId",
          });
        }

        // 🔥 Cancel subscription in Recharge
        const cancelRes = await fetch(
          `https://api.rechargeapps.com/subscriptions/${subscriptionId}`,
          {
            method: "PUT",
            headers: {
              "X-Recharge-Access-Token":
                process.env.RECHARGE_API_KEY,
              "X-Recharge-Version": "2021-11",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              status: "cancelled",
            }),
          }
        );

        const cancelData =
          await cancelRes.json();

        console.log(
          "CANCEL RESPONSE:",
          JSON.stringify(cancelData)
        );

        return res.json({
          success: true,
        });

      } catch (error) {

        console.error(error);

        return res.status(500).json({
          error: error.message,
        });
      }
    });
  }
);

// =======================
// ⏭️ SKIP NEXT ORDER
// =======================

exports.pauseSubscription = onRequest(
  {
    region: "europe-west1",
    secrets: ["RECHARGE_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {
      try {
        const { subscriptionId } = req.body;

        console.log(
          "SUBSCRIPTION ID:",
          subscriptionId
        );

        // 🔥 Get current subscription
        const subRes = await fetch(
          `https://api.rechargeapps.com/subscriptions/${subscriptionId}`,
          {
            headers: {
              "X-Recharge-Access-Token":
                process.env.RECHARGE_API_KEY,
              "X-Recharge-Version": "2021-11",
            },
          }
        );

        const subData = await subRes.json();

        console.log(
          "CURRENT SUB:",
          JSON.stringify(subData)
        );

        const currentDate =
          subData.subscription
            .next_charge_scheduled_at;

        // 🔥 Add 1 month
        const nextDate = new Date(currentDate);

        nextDate.setMonth(
          nextDate.getMonth() + 1
        );

        const formattedDate =
          nextDate.toISOString().split("T")[0];

        console.log(
          "NEW CHARGE DATE:",
          formattedDate
        );

        // 🔥 Update Recharge
        const updateRes = await fetch(
          `https://api.rechargeapps.com/subscriptions/${subscriptionId}`,
          {
            method: "PUT",
            headers: {
              "X-Recharge-Access-Token":
                process.env.RECHARGE_API_KEY,
              "X-Recharge-Version": "2021-11",
              "Content-Type":
                "application/json",
            },
            body: JSON.stringify({
              next_charge_scheduled_at:
                formattedDate,
            }),
          }
        );

        const updateData =
          await updateRes.json();

        console.log(
          "UPDATE RESPONSE:",
          JSON.stringify(updateData)
        );

        return res.json({
          success: true,
          nextChargeDate:
            formattedDate,
        });

      } catch (error) {
        console.error(error);

        return res.status(500).json({
          error: error.message,
        });
      }
    });
  }
);