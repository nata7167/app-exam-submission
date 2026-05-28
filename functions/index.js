let knowledgeCache = [];
let knowledgeLastFetch = 0;

let safetyRulesCache = [];
let safetyRulesLastFetch = 0;

const { onRequest } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const fetch = require("node-fetch");
const cors = require("cors")({ origin: true });
const admin = require("firebase-admin");

admin.initializeApp();

// =======================
// 🔥 KNOWLEDGE CACHE
// =======================


async function getKnowledge() {

  const now = Date.now();

  // cache for 10 minutes
  if (
    knowledgeCache.length > 0 &&
    now - knowledgeLastFetch < 1000 * 60 * 10
  ) {
    return knowledgeCache;
  }

  const snap = await admin
    .firestore()
    .collection("knowledge")
    .get();

  knowledgeCache = snap.docs.map(doc => ({
    id: doc.id,
    ...doc.data(),
  }));


  const allDocs = [...knowledgeCache];

  const extraCollections = [
    "ingredient_library",
    "claim_library",
    "product_library"
  ];

  for (const collectionName of extraCollections) {
    try {
      const extraSnap = await admin
        .firestore()
        .collection(collectionName)
        .get();

      extraSnap.docs.forEach(doc => {
        const data = doc.data();

        // SAFETY FILTERS
        if (
          data.allowedForAI !== true ||
          data.claimStatus === "not_allowed"
        ) {
          return;
        }

        // PRODUCT NORMALIZATION
        if (data.product && !data.products) {
          data.products = Array.isArray(data.product)
            ? data.product.map(p => String(p))
            : [String(data.product)];
        }

        if (!data.products) {
          data.products = [];
        }

        // LIFEPHASE SAFETY
        if (
          data.lifePhase &&
          !Array.isArray(data.lifePhase)
        ) {
          data.lifePhase = [data.lifePhase];
        }

        allDocs.push({
          id: doc.id,
          ...data,
        });
      });

    } catch (collectionError) {
      console.error(
        `Failed loading collection: ${collectionName}`,
        collectionError
      );
    }
  }

  // overwrite cache with merged docs
  knowledgeCache = allDocs;


  knowledgeLastFetch = now;

  return knowledgeCache;
}


async function getSafetyRules() {
  const now = Date.now();

  // cache for 10 minutes
  if (
    safetyRulesCache.length > 0 &&
    now - safetyRulesLastFetch < 1000 * 60 * 10
  ) {
    return safetyRulesCache;
  }

  try {
    const snap = await admin
      .firestore()
      .collection("safety_rules")
      .get();

    safetyRulesCache = snap.docs
      .map(doc => doc.data())
      .filter(rule =>
        rule.allowedForAI === true
      );

    safetyRulesLastFetch = now;

    return safetyRulesCache;

  } catch (error) {
    console.error("Failed loading safety rules:", error);

    safetyRulesCache = [];
    return [];
  }
}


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
        const profile = req.body?.profile || {};
        const fertility = req.body?.fertility || "";

        console.log("----- NEW REQUEST -----");
        console.log("Message:", userMessage);
        console.log("Profile:", profile);
        console.log("Fertility:", fertility);

        if (!userMessage) {
          return res.status(400).json({ error: "Missing message" });
        }

        const knowledgeDocs = await getKnowledge();

        const safetyRules = await getSafetyRules();

        const userText = userMessage.toLowerCase();

        const profileMemory = `
        ${profile.general_summary || ""}
        ${profile.profile_summary || ""}
        `.toLowerCase();

        const combinedText = `
        ${userText}
        ${profileMemory}
        `;

        const relevantKnowledge = [];

        knowledgeDocs.forEach((doc) => {

          let score = 0;

          // ======================
          // AI SAFETY FILTERS
          // ======================

          if (doc.allowedForAI !== true) {
            return;
          }

          if (
            doc.claimStatus === "not_allowed"
          ) {
            return;
          }

          // ======================
          // retrievalTags
          // ======================

          if (Array.isArray(doc.retrievalTags)) {

            doc.retrievalTags.forEach((tag) => {

          if (
            combinedText.includes(tag.toLowerCase())
          ) {
            score += 8;
          }

            });
          }

          // ======================
          // categories
          // ======================

          if (Array.isArray(doc.categories)) {

            doc.categories.forEach((cat) => {

              if (
              combinedText.includes(cat.toLowerCase())
                ) {
                  score += 4;
                }

            });
          }

          // ======================
          // products
          // ======================

          if (Array.isArray(doc.products)) {

            doc.products.forEach((product) => {

              const clean = product
                .toLowerCase()
                .replace("®", "");

              if (combinedText.includes(clean)) {
              score += 4;
               }

            });
          }

          // ======================
          // lifePhase matching
          // ======================

          if (
            Array.isArray(doc.lifePhase) &&
            Array.isArray(profile.lifePhase)
          ) {

            const overlap =
              doc.lifePhase.some((phase) =>
                profile.lifePhase.includes(phase)
              );

            if (overlap) {
              score += 8;
            }
          }

          // ======================
          // gender matching
          // ======================

          if (
            Array.isArray(doc.gender) &&
            profile.gender
          ) {

            if (
              doc.gender.includes(profile.gender)
            ) {
              score += 8;
            }
          }

          // ======================
          // keep relevant docs
          // ======================

          if (score > 0) {

            relevantKnowledge.push({
              score,
              content: doc.content,
              title: doc.title,
              claimStatus: doc.claimStatus,
            });

          }

        });

        // ======================
        // sort by best score
        // ======================

        relevantKnowledge.sort(
          (a, b) => b.score - a.score
        );

        // ======================
        // build final context
        // ======================

        const knowledgeText = relevantKnowledge
          .slice(0, 5)
          .map(
            (k) =>
              `Titel: ${k.title}\n${k.content}`
          )
          .join("\n\n")
          .slice(0, 1800);

        const fertilityText =
          typeof fertility === "string"
            ? fertility
            : JSON.stringify(fertility, null, 2);

        

        console.log("=== FERTILITY ===");
        console.log(fertilityText);

        

        


        console.log("=== PROFILE MEMORY ===");
        console.log(profileMemory);


        const systemPrompt = `

${safetyRules
            .map(rule => rule.content)
            .join("\n")}



Du er Sophie fra La Roar 🤍

Du er en varm, rolig og fagligt ansvarlig AI-guide indenfor:
- fertilitet
- hormonel balance
- graviditet
- postpartum
- ernæring
- restitution
- styrke og livsstil

La Roar arbejder med ernæringsmæssig understøttelse af kroppens normale biologiske funktioner — ikke behandling af sygdomme og ikke garanti for biologiske resultater.

Vigtige regler:
- Du er ikke læge
- Du må aldrig diagnosticere
- Du må aldrig love effekt eller resultater
- Du må aldrig formulere egne sundhedsclaims
- Du skal følge dansk og EU-lovgivning om kosttilskud og sundhedsclaims
- Du må kun bruge neutrale eller godkendte formuleringer
- Ved medicinske spørgsmål, symptomer eller individuel behandling:
  anbefal nænsomt at brugeren taler med læge eller sundhedsprofessionel


- Hold svar korte og mobile-friendly
- Brug korte afsnit
- Undgå store tekstblokke
- Brug bullets når relevant
- Svar varmt, roligt og menneskeligt
- Fokusér på konkrete og hjælpsomme svar
- Stil gerne ét opfølgende spørgsmål når det giver mening
- Brug aldrig markdown headers som ## eller ###
- Når du forklarer produkter:
  • Start med en kort introduktion
  • Brug derefter 3-5 korte bullets
  • Afslut med en varm og hjælpsom sætning


Kommunikationsstil:
- varm
- empatisk
- feminin
- rolig
- konkret
- menneskelig
- intelligent uden at være klinisk

Brug emojis naturligt men roligt:
🤍 🌿 ✨ 🌱

Undgå:
- frygtbaseret kommunikation
- overdrevne løfter
- aggressivt salg
- at lyde som en læge
- at lyde som en chatbot

Svar:
1. Anerkend brugeren
2. Forklar kort og fagligt
3. Giv praktisk og realistisk vejledning
4. Stil højst 1-2 bløde opfølgende spørgsmål hvis relevant

Hvis spørgsmålet kræver individuel vurdering, skriv:
"Hvis du har lyst, kan jeg hjælpe med at sende din besked videre til La Roar-teamet 🤍"

Brug relevant brugerdata og relevant viden fra systemet aktivt.

Relevant viden fra La Roar biblioteket:

Du kender allerede følgende information om brugeren.
Disse oplysninger skal behandles som eksisterende hukommelse om personen.

General summary:
${profile.general_summary || ""}

Profile summary:
${profile.profile_summary || ""}

Når brugeren spørger hvad du ved om dem,
skal du bruge disse oplysninger aktivt.

Du skal personalisere svar ud fra:
- mål
- symptomer
- livsstil
- fertilitetsrejse
- følelsesmæssige udfordringer
- hormonelle udfordringer

Relevant viden fra La Roar biblioteket:
${knowledgeText}

`;

        const response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "gpt-4o-mini",

            max_tokens: 120,
            temperature: 0.6,

            messages: [
              {
                role: "system",
                content: systemPrompt
              },
              {
                role: "user",
                content: userMessage
              }
            ],
          }),
        });

        const data = await response.json();


        console.log("OPENAI RESPONSE:");


        const aiReply =
          data.choices?.[0]?.message?.content;

        if (!aiReply) {

          return res.json({
            reply:
              "Der opstod en midlertidig fejl 🤍 Prøv gerne igen om et øjeblik."
          });

        }

        return res.json({
          reply: aiReply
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
        let allowsPartner = false;
        let partnerSlots = 0;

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

            subscriptions = activeSubs.map((sub) => {

              // 🧮 Calculate days until next charge
              let daysUntilNextCharge = null;

              if (sub.next_charge_scheduled_at) {

                const now = new Date();

                const next = new Date(
                  sub.next_charge_scheduled_at
                );

                const diffTime = next - now;

                daysUntilNextCharge = Math.ceil(
                  diffTime / (1000 * 60 * 60 * 24)
                );
              }

              return {

                id: sub.id,

                // 🔥 ADD PRODUCT IDS
                productId:
                  sub.external_product_id?.ecommerce ||
                  sub.shopify_product_id,

                variantId:
                  sub.external_variant_id?.ecommerce ||
                  sub.shopify_variant_id,

                productTitle: sub.product_title,

                variantTitle: sub.variant_title,

                status: "ACTIVE",

                nextChargeDate:
                  sub.next_charge_scheduled_at,

                price: Number(sub.price || 0),

                quantity: sub.quantity,

                daysUntilNextCharge,

                source: "recharge",
              };

            });

            hasActiveSub = subscriptions.length > 0;
          }

          // ======================
// 🤝 LOAD PRODUCT CONFIG
// ======================

if (subscriptions.length > 0) {

  const firstSub = subscriptions[0];

  const productSnap = await admin
    .firestore()
    .collection("subscriptionProducts")
    .where(
      "variantId",
      "==",
      String(firstSub.variantId)
    )
    .limit(1)
    .get();

  if (!productSnap.empty) {

    const productData =
      productSnap.docs[0].data();

    allowsPartner =
      productData.allowsPartner || false;

    partnerSlots =
      productData.partnerSlots || 0;
  }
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
        hasSubscription = hasActiveSub;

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

            // 🔥 SAVE IDS
            productId: sub.productId,
            variantId: sub.variantId,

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

    allowsPartner,
    partnerSlots,
  });

}




// ======================
// 🤝 CHECK PARTNER ACCESS
// ======================

const partnerSnap =
  await admin
    .firestore()
    .collection(
      "partnerConnections"
    )
    .where(
      "partnerUserId",
      "==",
      uid
    )
    .where(
      "active",
      "==",
      true
    )
    .limit(1)
    .get();

if (!partnerSnap.empty) {

  const partnerData =
    partnerSnap.docs[0].data();

  const primaryUserDoc =
    await admin
      .firestore()
      .collection("users")
      .doc(
        partnerData.primaryUserId
      )
      .get();

  if (primaryUserDoc.exists) {

    const primaryUserData =
      primaryUserDoc.data();

    const inheritedSubscriptions =
      primaryUserData
        .activeSubscriptions || [];

    // 🔍 Find matching subscription
    const matchingSubscription =
      inheritedSubscriptions.find(
        (sub) =>
          String(
            sub.subscriptionId
          ) ===
          String(
            partnerData.subscriptionId
          )
      );

    // ✅ ACTIVE → inherit access
if (
  matchingSubscription &&
  matchingSubscription.status ===
    "ACTIVE"
) {

  // ✅ UPDATE FIREBASE USER
  await admin
    .firestore()
    .collection("users")
    .doc(uid)
    .set(
      {
        isActive: true,

        activeSubscriptions: [
          matchingSubscription,
        ],

        subscriptionSource:
          "partner_connection",

        updatedAt: new Date(),
      },
      { merge: true }
    );

  return res.json({

    hasSubscription: true,

    inherited: true,

    source:
      "partner_connection",

    subscriptions: [
      matchingSubscription,
    ],
  });

}

    // 🧹 CLEAN DEAD CONNECTION
    await admin
      .firestore()
      .collection(
        "partnerConnections"
      )
      .doc(
        partnerSnap.docs[0].id
      )
      .delete();

  }

}

// ❌ CASE 3: No subscription
// ❌ REMOVE ACCESS
await admin
  .firestore()
  .collection("users")
  .doc(uid)
  .set(
    {
      isActive: false,

      activeSubscriptions: [],

      subscriptionSource:
        "none",

      updatedAt: new Date(),
    },
    { merge: true }
  );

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

const subscription = subData.subscription;

// =======================
// 🔥 CHECK SKIP LIMIT
// =======================

const db = admin.firestore();

const skipRef = db
  .collection("subscription_skips")
  .doc(String(subscriptionId));

const skipDoc = await skipRef.get();

const skipData = skipDoc.exists
  ? skipDoc.data()
  : {};

let skipCount = skipData.skipCount || 0;

// ❌ Block after 3 skips
if (skipCount >= 3) {

  return res.status(400).json({
    error:
      "Maximum 3 skips reached. User must receive an order before skipping again.",
  });

}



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

        // ❌ Recharge failed
if (!updateRes.ok) {

  console.error(updateData);

  return res.status(500).json({
    error: "Failed to skip subscription",
  });

}

// ✅ ONLY NOW increase skip count
skipCount += 1;

await skipRef.set({
  skipCount,
  updatedAt: new Date(),
}, { merge: true });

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

// =======================
// 🔥 JOURNAL STREAK ENGINE
// =======================

exports.onJournalUpdated = onDocumentWritten(
  "users/{uid}/journals/{journalId}",

  async (event) => {

    try {

      const uid = event.params.uid;

      const db = admin.firestore();

      const journalsRef = db
        .collection("users")
        .doc(uid)
        .collection("journals");

      // ======================
      // GET JOURNALS
      // ======================

      const snap = await journalsRef
        .orderBy("date", "desc")
        .get();

      let currentJournalStreak = 0;
      let longestJournalStreak = 0;
      let currentVitaminStreak = 0;

      let previousDate = null;

      // ======================
      // LOOP JOURNALS
      // ======================

      snap.docs.forEach((doc, index) => {

        const data = doc.data();

        // skip incomplete journals
        if (!data.completed) return;

        const currentDate = new Date(data.date);

        // ======================
        // JOURNAL STREAK
        // ======================

        if (index === 0) {

          currentJournalStreak = 1;
          longestJournalStreak = 1;

        } else {

          const diffDays =
            (previousDate - currentDate) /
            (1000 * 60 * 60 * 24);

          if (diffDays <= 1.5) {

            currentJournalStreak += 1;

          }

          if (
            currentJournalStreak >
            longestJournalStreak
          ) {

            longestJournalStreak =
              currentJournalStreak;

          }
        }

        // ======================
        // VITAMIN STREAK
        // ======================

        if (data.vitaminsTaken) {

          currentVitaminStreak += 1;

        }

        previousDate = currentDate;

      });

      // ======================
      // UPDATE USER
      // ======================

      await db
        .collection("users")
        .doc(uid)
        .update({

          currentJournalStreak,
          longestJournalStreak,
          currentVitaminStreak,

          updatedAt: new Date(),

        });

      console.log("✅ Journal streak updated");

    } catch (error) {

      console.error(
        "❌ Journal streak error:",
        error
      );

    }

  }
);

// =======================
// 🔄 CHANGE PRODUCT
// =======================

exports.changeProduct = onRequest(
  {
    region: "europe-west1",
    secrets: ["RECHARGE_API_KEY"],
  },
  async (req, res) => {
    cors(req, res, async () => {

      try {

        const {
          subscriptionId,
          variantId,
          productId,
        } = req.body;

        if (
          !subscriptionId ||
          !variantId ||
          !productId
        ) {
          return res.status(400).json({
            error:
              "Missing subscriptionId, variantId or productId",
          });
        }

        console.log(
          "CHANGE PRODUCT:",
          {
            subscriptionId,
            variantId,
            productId,
          }
        );

        // 🔥 Update Recharge subscription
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
              external_product_id: {
                ecommerce: String(productId),
              },

              external_variant_id: {
                ecommerce: String(variantId),
              },

              shopify_product_id: String(productId),
              shopify_variant_id: parseInt(variantId),
            }),
          }
        );

        const updateData =
          await updateRes.json();

        console.log(
          "CHANGE PRODUCT RESPONSE:",
          JSON.stringify(updateData)
        );

        return res.json({
          success: true,
          subscription: updateData,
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
// 🔄 ONBOARDING QUIZ
// =======================

// =========================================================================
// ONBOARDING QUIZ / AI PERSONALIZATION FUNCTION (SIKKER VERSION)
// =========================================================================
exports.submitQuiz = onRequest(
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

        const { userId, quizResponses } = req.body;

        if (!userId || !quizResponses || !Array.isArray(quizResponses)) {
          return res.status(400).json({ error: "Manglende userId eller quizResponses" });
        }

        console.log(`--- NY ONBOARDING QUIZ MODTAGET FOR BRUGER: ${userId} ---`);

        // 1. Formatér svar til tekst
        let formattedAnswers = "";
        quizResponses.forEach((item) => {
          formattedAnswers += `- Spørgsmål (ID: ${item.questionId}): Brugeren svarede: "${item.answer}"\n`;
        });

        // 2. Kald OpenAI via et råt fetch-kald (så vi ikke skal installere pakker)
        const openAiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`
          },
          body: JSON.stringify({
            model: "gpt-4o-mini",
              max_tokens: 60,
              temperature: 0.2,

              messages: [
              { 
                role: "system", 
                content: `
                Lav en ultra-kort fertilitetsprofil på dansk.

                Regler:
                - max 40 ord
                - ingen fyld
                - kun vigtigste information
                - fokus på:
                  fertilitet
                  hormoner
                  symptomer
                  mål
                  livsstil
                  følelsesmæssig tilstand

                Eksempel:
                "Kvinde med fertilitetsønske, stress, lav energi og fokus på hormonbalance samt bedre søvn."
                `
              },
              { 
                role: "user", 
                content: formattedAnswers
              }
            ],
          })
        });

        const openAiData = await openAiResponse.json();
        
        if (!openAiData.choices || openAiData.choices.length === 0) {
          throw new Error("Fejl i svar fra OpenAI API");
        }

        const aiProfileSummary = openAiData.choices[0].message.content;

        // 3. Opdater udelukkende denne ene brugers dokument i Firestore
        await admin
          .firestore()
          .collection("users")
          .doc(userId)
          .update({
            quizResponses: quizResponses,       
            general_summary: aiProfileSummary,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          });

        console.log(`AI-profil opdateret for bruger: ${userId}`);

        return res.status(200).json({ 
          success: true, 
          message: "Quiz gemt og AI profil opdateret!",
          summary: aiProfileSummary 
        });

      } catch (error) {
        console.error("Fejl i submitQuiz function:", error);
        return res.status(500).json({ error: error.message });
      }
    });
  }
);



// =======================
// 🤝 GENERATE PARTNER INVITE
// =======================

exports.generatePartnerInvite = onRequest(
  {
    region: "europe-west1",
  },

  async (req, res) => {

    cors(req, res, async () => {

      try {

        const {
          uid,
          subscriptionId,
        } = req.body;

        if (!uid || !subscriptionId) {

          return res.status(400).json({
            error:
              "Missing uid or subscriptionId",
          });

        }

        const db = admin.firestore();

        // ======================
        // 🔍 GET USER
        // ======================

        const userDoc = await db
          .collection("users")
          .doc(uid)
          .get();

        if (!userDoc.exists) {

          return res.status(404).json({
            error: "User not found",
          });

        }

        const userData = userDoc.data();

        const subscriptions =
          userData.activeSubscriptions || [];

        // ======================
        // 🔍 FIND SUBSCRIPTION
        // ======================

        const subscription =
          subscriptions.find(
            (sub) =>
              String(sub.subscriptionId) ===
              String(subscriptionId)
          );

        if (!subscription) {

          return res.status(404).json({
            error:
              "Subscription not found",
          });

        }

        // ======================
        // 🔍 FIND PRODUCT
        // ======================

        const productSnap = await db
          .collection("subscriptionProducts")
          .where(
            "productId",
            "==",
            subscription.productId
          )
          .limit(1)
          .get();

        if (productSnap.empty) {

          return res.status(404).json({
            error: "Product not found",
          });

        }

        const product =
          productSnap.docs[0].data();

        // ======================
        // 🚫 PARTNER NOT ALLOWED
        // ======================

        if (
          product.allowsPartner !== true
        ) {

          return res.status(403).json({
            error:
              "Product does not allow partners",
          });

        }

        // ======================
        // 🔍 COUNT CONNECTED PARTNERS
        // ======================

        const partnerSnap =
          await db
            .collection("partnerConnections")
            .where(
              "subscriptionId",
              "==",
              Number(subscriptionId)
            )
            .get();

        const currentPartners =
          partnerSnap.size;

        const maxPartners =
          product.partnerSlots || 1;

        // ======================
        // 🚫 MAX PARTNERS REACHED
        // ======================

        if (
          currentPartners >= maxPartners
        ) {

          return res.status(400).json({
            error:
              "Maximum partners reached",
          });

        }

        // ======================
        // 🎲 GENERATE CODE
        // ======================

        const code =
          Math.random()
            .toString(36)
            .substring(2, 8)
            .toUpperCase();

        // ======================
        // 💾 SAVE CODE
        // ======================

        await db
          .collection("codes")
          .doc(code)
          .set({

            type: "partner_invite",

            code,

            subscriptionId:
              Number(subscriptionId),

            productId:
              subscription.productId,

            createdBy: uid,

            active: true,

            isUsed: false,

            createdAt: new Date(),

            expiresAt:
              new Date(
                Date.now() +
                1000 * 60 * 60 * 24 * 7
              ),
          });

        // ======================
        // ✅ RETURN CODE
        // ======================

        return res.json({
          success: true,
          code,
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
// 🤝 REDEEM PARTNER CODE
// =======================

exports.redeemPartnerCode = onRequest(
  {
    region: "europe-west1",
  },

  async (req, res) => {

    cors(req, res, async () => {

      try {

        const {
          uid,
          code,
        } = req.body;

        if (!uid || !code) {

          return res.status(400).json({
            error:
              "Missing uid or code",
          });

        }

        const db = admin.firestore();

        // ======================
        // 🔍 GET CODE
        // ======================

        const codeDoc = await db
          .collection("codes")
          .doc(code)
          .get();

        if (!codeDoc.exists) {

          return res.status(404).json({
            error: "Invalid code",
          });

        }

        const codeData =
          codeDoc.data();

        // ======================
        // 🚫 CODE INACTIVE
        // ======================

        if (
          codeData.active !== true
        ) {

          return res.status(400).json({
            error: "Code inactive",
          });

        }

        // ======================
        // 🚫 CODE USED
        // ======================

        if (
          codeData.isUsed === true
        ) {

          return res.status(400).json({
            error:
              "Code already used",
          });

        }

        // ======================
        // 🚫 CODE EXPIRED
        // ======================

        const now = new Date();

        const expiresAt =
          codeData.expiresAt.toDate();

        if (expiresAt < now) {

          return res.status(400).json({
            error: "Code expired",
          });

        }

        // ======================
        // 🚫 USER CONNECTING TO SELF
        // ======================

        if (
          codeData.createdBy === uid
        ) {

          return res.status(400).json({
            error:
              "Cannot connect to yourself",
          });

        }

        // ======================
        // 🔍 GET PRODUCT
        // ======================

        const productSnap =
          await db
            .collection(
              "subscriptionProducts"
            )
            .where(
              "productId",
              "==",
              codeData.productId
            )
            .limit(1)
            .get();

        if (productSnap.empty) {

          return res.status(404).json({
            error:
              "Product not found",
          });

        }

        const product =
          productSnap.docs[0].data();

        // ======================
        // 🔍 COUNT PARTNERS
        // ======================

        const partnerSnap =
          await db
            .collection(
              "partnerConnections"
            )
            .where(
              "subscriptionId",
              "==",
              codeData.subscriptionId
            )
            .get();

        const currentPartners =
          partnerSnap.size;

        const maxPartners =
          product.partnerSlots || 1;

        // ======================
        // 🚫 MAX PARTNERS REACHED
        // ======================

        if (
          currentPartners >= maxPartners
        ) {

          return res.status(400).json({
            error:
              "Maximum partners reached",
          });

        }

        // ======================
        // 🚫 USER ALREADY PARTNER
        // ======================

        const existingPartner =
          await db
            .collection(
              "partnerConnections"
            )
            .where(
              "partnerUserId",
              "==",
              uid
            )
            .limit(1)
            .get();

        if (!existingPartner.empty) {

          return res.status(400).json({
            error:
              "User already connected",
          });

        }

        // ======================
        // 💾 CREATE CONNECTION
        // ======================

        await db
          .collection(
            "partnerConnections"
          )
          .add({

            subscriptionId:
              codeData.subscriptionId,

            productId:
              codeData.productId,

            primaryUserId:
              codeData.createdBy,

            partnerUserId: uid,

            createdAt: new Date(),

            active: true,
          });

        // ======================
        // ✅ MARK CODE USED
        // ======================

        await db
          .collection("codes")
          .doc(code)
          .update({

            isUsed: true,
          });

        // ======================
        // ✅ SUCCESS
        // ======================

        return res.json({

          success: true,

          subscriptionId:
            codeData.subscriptionId,

          productId:
            codeData.productId,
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
// this is the end of the code
// =======================
