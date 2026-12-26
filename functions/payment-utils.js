const crypto = require("node:crypto");

const SUPPORTED_CURRENCIES = new Set(["usd", "eur", "gbp"]);
const MIN_AMOUNT_MINOR = 100;
const MAX_AMOUNT_MINOR = 100000000;

function parseAmount(amountMinor, currency) {
  if (!SUPPORTED_CURRENCIES.has(currency)) {
    throw new RangeError("Choose USD, EUR, or GBP.");
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor < MIN_AMOUNT_MINOR || amountMinor > MAX_AMOUNT_MINOR) {
    throw new RangeError("Payment amount must be between 1.00 and 1,000,000.00.");
  }
  return amountMinor;
}

function calculatePlatformFee(amountMinor, basisPoints) {
  return Math.round(amountMinor * basisPoints / 10000);
}

function contentAad(postId, ownerUid, currency, amountMinor) {
  return Buffer.from(`${postId}:${ownerUid}:${currency}:${amountMinor}`);
}

function encryptPaidText(key, postId, ownerUid, currency, amountMinor, text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(contentAad(postId, ownerUid, currency, amountMinor));
  const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function decryptPaidText(key, postId, data) {
  const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(data.iv, "base64"),
  );
  decipher.setAAD(contentAad(postId, data.ownerUid, data.currency, data.priceMinor));
  decipher.setAuthTag(Buffer.from(data.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(data.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

module.exports = {
  calculatePlatformFee,
  decryptPaidText,
  encryptPaidText,
  parseAmount,
};
