const admin = require("firebase-admin");
const Stripe = require("stripe");
const {defineSecret, defineString} = require("firebase-functions/params");
const {onCall, onRequest, HttpsError} = require("firebase-functions/v2/https");
const {logger} = require("firebase-functions");
const {
  calculatePlatformFee,
  decryptPaidText: decryptText,
  encryptPaidText: encryptText,
  parseAmount,
} = require("./payment-utils");

admin.initializeApp();

const db = admin.firestore();
const REGION = "us-central1";
const PLATFORM_FEE_BPS = 1500;
const stripeSecret = defineSecret("STRIPE_SECRET_KEY");
const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const paidContentKey = defineSecret("PAID_CONTENT_KEY");
const appUrlParam = defineString("CONNECTA_APP_URL");
const platformCountryParam = defineString("STRIPE_PLATFORM_COUNTRY");

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }
  return request.auth.uid;
}

function getStripe() {
  const secret = stripeSecret.value();
  if (!secret) {
    throw new HttpsError("failed-precondition", "Stripe is not configured.");
  }
  return new Stripe(secret);
}

function getPaidContentEncryptionKey() {
  const key = Buffer.from(paidContentKey.value(), "base64");
  if (key.length !== 32) {
    throw new HttpsError("failed-precondition", "Paid content encryption is not configured.");
  }
  return key;
}

function getAppUrl() {
  let url;
  try {
    url = new URL(appUrlParam.value());
  } catch {
    throw new HttpsError("failed-precondition", "Set CONNECTA_APP_URL to the deployed website URL.");
  }
  if (url.protocol !== "https:") {
    throw new HttpsError("failed-precondition", "CONNECTA_APP_URL must use HTTPS.");
  }
  return url;
}

function getPlatformCountry() {
  const country = platformCountryParam.value().trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new HttpsError("failed-precondition", "Set STRIPE_PLATFORM_COUNTRY to your Stripe account's country code.");
  }
  return country;
}

function parseCheckoutAmount(amountMinor, currency) {
  try {
    return parseAmount(amountMinor, currency);
  } catch (error) {
    throw new HttpsError("invalid-argument", error.message);
  }
}

function decryptPaidText(postId, data) {
  try {
    return decryptText(getPaidContentEncryptionKey(), postId, data);
  } catch (error) {
    logger.error("Could not decrypt paid post content", {postId, error: error.message});
    throw new HttpsError("failed-precondition", "This paid post is unavailable.");
  }
}

async function getCreatorAccount(stripe, creatorUid) {
  const creator = await db.collection("users").doc(creatorUid).get();
  const accountId = creator.get("stripeAccountId");
  if (!accountId) {
    throw new HttpsError("failed-precondition", "This creator has not set up payouts yet.");
  }
  const account = await stripe.accounts.retrieve(accountId);
  if (account.metadata?.firebaseUid !== creatorUid) {
    throw new HttpsError("failed-precondition", "Creator payout account ownership could not be verified.");
  }
  if (!account.charges_enabled || !account.payouts_enabled) {
    throw new HttpsError("failed-precondition", "This creator must finish Stripe payout setup first.");
  }
  return account;
}

async function recordPaidCheckout(session) {
  if (session.payment_status !== "paid") {
    return;
  }
  const {type, buyerUid, creatorUid, postId} = session.metadata || {};
  if (!buyerUid || !creatorUid || !session.id) {
    logger.error("Paid Checkout Session is missing metadata", {sessionId: session.id});
    return;
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  if (type === "paid-post" && postId) {
    await db.collection("users").doc(buyerUid).collection("paidPosts").doc(postId).set({
      sessionId: session.id,
      creatorUid,
      amountMinor: session.amount_total,
      currency: session.currency,
      paymentIntentId: session.payment_intent,
      refunded: false,
      purchasedAt: now,
    }, {merge: true});
  } else if (type === "tip") {
    await db.collection("tips").doc(session.id).set({
      sessionId: session.id,
      buyerUid,
      creatorUid,
      amountMinor: session.amount_total,
      currency: session.currency,
      paymentIntentId: session.payment_intent,
      platformFeeMinor: calculatePlatformFee(session.amount_total, PLATFORM_FEE_BPS),
      createdAt: now,
    }, {merge: true});
  }
}

async function recordRefundedPayment(paymentIntent) {
  const {type, buyerUid, postId} = paymentIntent.metadata || {};
  if (type === "paid-post" && buyerUid && postId) {
    const purchaseRef = db.collection("users").doc(buyerUid).collection("paidPosts").doc(postId);
    const purchase = await purchaseRef.get();
    if (purchase.exists && purchase.get("paymentIntentId") === paymentIntent.id) {
      await purchaseRef.set({
        refunded: true,
        refundedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, {merge: true});
    }
  } else if (type === "tip" && paymentIntent.id) {
    const tips = await db.collection("tips").where("paymentIntentId", "==", paymentIntent.id).get();
    const batch = db.batch();
    tips.docs.forEach((tip) => batch.update(tip.ref, {
      refunded: true,
      refundedAt: admin.firestore.FieldValue.serverTimestamp(),
    }));
    if (!tips.empty) {
      await batch.commit();
    }
  }
}

exports.startCreatorOnboarding = onCall({
  region: REGION,
  secrets: [stripeSecret],
}, async (request) => {
  const uid = requireUser(request);
  const stripe = getStripe();
  const userRef = db.collection("users").doc(uid);
  const userSnap = await userRef.get();
  const existingAccountId = userSnap.get("stripeAccountId");
  let accountId = existingAccountId;

  if (accountId) {
    const existing = await stripe.accounts.retrieve(accountId);
    if (existing.metadata?.firebaseUid !== uid || existing.country !== getPlatformCountry()) {
      throw new HttpsError("failed-precondition", "Creator accounts must use the platform's registered country.");
    }
  } else {
    const account = await stripe.accounts.create({
      type: "express",
      country: getPlatformCountry(),
      email: request.auth.token.email,
      capabilities: {
        card_payments: {requested: true},
        transfers: {requested: true},
      },
      metadata: {firebaseUid: uid},
    }, {idempotencyKey: `connect-account-${uid}`});
    accountId = account.id;
    await userRef.set({stripeAccountId: accountId}, {merge: true});
  }

  const baseUrl = getAppUrl().toString();
  const link = await stripe.accountLinks.create({
    account: accountId,
    refresh_url: baseUrl,
    return_url: baseUrl,
    type: "account_onboarding",
  });
  return {url: link.url};
});

exports.createPremiumPost = onCall({
  region: REGION,
  secrets: [stripeSecret, paidContentKey],
}, async (request) => {
  const uid = requireUser(request);
  const teaser = typeof request.data?.text === "string" ? request.data.text.trim() : "";
  const premiumText = typeof request.data?.premiumText === "string" ? request.data.premiumText.trim() : "";
  const currency = typeof request.data?.currency === "string" ? request.data.currency.toLowerCase() : "";
  const priceMinor = request.data?.priceMinor;
  parseCheckoutAmount(priceMinor, currency);
  if (!teaser || teaser.length > 1000 || !premiumText || premiumText.length > 5000) {
    throw new HttpsError("invalid-argument", "Add a teaser and paid text (up to 5,000 characters).");
  }

  const stripe = getStripe();
  await getCreatorAccount(stripe, uid);
  const user = await db.collection("users").doc(uid).get();
  const name = user.get("name") || request.auth.token.name || "Connecta member";
  const imageURL = typeof request.data?.imageURL === "string" ? request.data.imageURL : "";
  if (imageURL) {
    let image;
    try {
      image = new URL(imageURL);
    } catch {
      throw new HttpsError("invalid-argument", "Post image URL is invalid.");
    }
    if (image.protocol !== "https:") {
      throw new HttpsError("invalid-argument", "Post image URL must use HTTPS.");
    }
  }

  const postRef = db.collection("posts").doc();
  const paid = encryptText(getPaidContentEncryptionKey(), postRef.id, uid, currency, priceMinor, premiumText);
  await postRef.set({
    uid,
    name,
    text: teaser,
    imageURL,
    isPaid: true,
    priceMinor,
    currency,
    likes: [],
    comments: [],
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  try {
    await db.collection("paidContent").doc(postRef.id).set({
      ...paid,
      ownerUid: uid,
      currency,
      priceMinor,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    await postRef.delete();
    throw error;
  }
  return {postId: postRef.id};
});

exports.createCreatorCheckout = onCall({
  region: REGION,
  secrets: [stripeSecret],
}, async (request) => {
  const buyerUid = requireUser(request);
  const stripe = getStripe();
  const type = request.data?.type;
  const currency = typeof request.data?.currency === "string" ? request.data.currency.toLowerCase() : "";
  let creatorUid;
  let postId = "";
  let amountMinor;
  let productName;

  if (type === "tip") {
    creatorUid = request.data?.creatorUid;
    amountMinor = parseCheckoutAmount(request.data?.amountMinor, currency);
    productName = "Connecta creator tip";
  } else if (type === "paid-post") {
    postId = typeof request.data?.postId === "string" ? request.data.postId : "";
    if (!postId) {
      throw new HttpsError("invalid-argument", "Paid post ID is required.");
    }
    const paidSnap = await db.collection("paidContent").doc(postId).get();
    if (!paidSnap.exists) {
      throw new HttpsError("not-found", "Paid post not found.");
    }
    const paid = paidSnap.data();
    decryptPaidText(postId, paid);
    creatorUid = paid.ownerUid;
    amountMinor = parseCheckoutAmount(paid.priceMinor, paid.currency);
    if (currency !== paid.currency) {
      throw new HttpsError("invalid-argument", "Paid post currency does not match.");
    }
    productName = "Connecta premium post";

    const owned = await db.collection("users").doc(buyerUid).collection("paidPosts").doc(postId).get();
    if (owned.exists && !owned.get("refunded")) {
      throw new HttpsError("already-exists", "You already unlocked this post.");
    }
  } else {
    throw new HttpsError("invalid-argument", "Choose a tip or paid-post purchase.");
  }

  if (typeof creatorUid !== "string" || creatorUid === buyerUid) {
    throw new HttpsError("invalid-argument", "Choose another creator.");
  }
  const account = await getCreatorAccount(stripe, creatorUid);
  const url = getAppUrl();
  const successUrl = new URL(url);
  successUrl.search = "";
  successUrl.searchParams.set("payment", "success");
  successUrl.searchParams.set("session_id", "{CHECKOUT_SESSION_ID}");
  const cancelUrl = new URL(url);
  cancelUrl.search = "";
  cancelUrl.searchParams.set("payment", "cancelled");
  const platformFeeMinor = calculatePlatformFee(amountMinor, PLATFORM_FEE_BPS);

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    line_items: [{
      quantity: 1,
      price_data: {
        currency,
        unit_amount: amountMinor,
        product_data: {name: productName},
      },
    }],
    payment_intent_data: {
      application_fee_amount: platformFeeMinor,
      transfer_data: {destination: account.id},
      metadata: {type, buyerUid, creatorUid, postId},
    },
    metadata: {
      type,
      buyerUid,
      creatorUid,
      postId,
    },
    success_url: successUrl.toString().replace("%7BCHECKOUT_SESSION_ID%7D", "{CHECKOUT_SESSION_ID}"),
    cancel_url: cancelUrl.toString(),
  });
  return {url: session.url};
});

exports.getPremiumPost = onCall({
  region: REGION,
  secrets: [stripeSecret, paidContentKey],
}, async (request) => {
  const uid = requireUser(request);
  const postId = typeof request.data?.postId === "string" ? request.data.postId : "";
  if (!postId) {
    throw new HttpsError("invalid-argument", "Paid post ID is required.");
  }
  const paidSnap = await db.collection("paidContent").doc(postId).get();
  if (!paidSnap.exists) {
    throw new HttpsError("not-found", "Paid post not found.");
  }
  const paid = paidSnap.data();
  if (paid.ownerUid !== uid) {
    const purchase = await db.collection("users").doc(uid).collection("paidPosts").doc(postId).get();
    if (!purchase.exists || !purchase.get("sessionId") || purchase.get("refunded")) {
      throw new HttpsError("permission-denied", "Purchase this post to unlock it.");
    }
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(purchase.get("sessionId"));
    if (
      session.payment_status !== "paid" ||
      session.metadata?.buyerUid !== uid ||
      session.metadata?.creatorUid !== paid.ownerUid ||
      session.metadata?.postId !== postId ||
      session.amount_total !== paid.priceMinor ||
      session.currency !== paid.currency
    ) {
      throw new HttpsError("permission-denied", "A verified purchase is required to unlock this post.");
    }
    const refunds = await stripe.refunds.list({payment_intent: session.payment_intent, limit: 100});
    if (refunds.data.some((refund) => refund.status === "succeeded")) {
      throw new HttpsError("permission-denied", "This purchase was refunded and can no longer be viewed.");
    }
  }
  return {text: decryptPaidText(postId, paid)};
});

exports.listPurchasedPosts = onCall({region: REGION}, async (request) => {
  const uid = requireUser(request);
  const purchases = await db.collection("users").doc(uid).collection("paidPosts").get();
  return {
    postIds: purchases.docs
        .filter((purchase) => !purchase.get("refunded"))
        .map((purchase) => purchase.id),
  };
});

exports.finalizeCreatorCheckout = onCall({
  region: REGION,
  secrets: [stripeSecret],
}, async (request) => {
  const uid = requireUser(request);
  const sessionId = typeof request.data?.sessionId === "string" ? request.data.sessionId : "";
  if (!sessionId) {
    throw new HttpsError("invalid-argument", "Checkout session ID is required.");
  }
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.payment_status !== "paid" || session.metadata?.buyerUid !== uid) {
    throw new HttpsError("permission-denied", "This payment could not be verified.");
  }
  await recordPaidCheckout(session);
  return {type: session.metadata.type, postId: session.metadata.postId || ""};
});

exports.stripeWebhook = onRequest({
  region: REGION,
  secrets: [stripeSecret, stripeWebhookSecret],
}, async (request, response) => {
  const signature = request.get("stripe-signature");
  let event;
  try {
    event = getStripe().webhooks.constructEvent(
        request.rawBody,
        signature,
        stripeWebhookSecret.value(),
    );
  } catch (error) {
    logger.warn("Stripe webhook signature validation failed", {message: error.message});
    response.status(400).send("Invalid Stripe signature.");
    return;
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    try {
      await recordPaidCheckout(event.data.object);
    } catch (error) {
      logger.error("Could not record completed Stripe Checkout", {eventId: event.id, message: error.message});
      response.status(500).send("Could not record payment.");
      return;
    }
  } else if (event.type === "charge.refunded") {
    try {
      const paymentIntentId = event.data.object.payment_intent;
      if (paymentIntentId) {
        const intent = await getStripe().paymentIntents.retrieve(paymentIntentId);
        await recordRefundedPayment(intent);
      }
    } catch (error) {
      logger.error("Could not record Stripe refund", {eventId: event.id, message: error.message});
      response.status(500).send("Could not record refund.");
      return;
    }
  }
  response.status(200).send("ok");
});
