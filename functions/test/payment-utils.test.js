const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const {
  calculatePlatformFee,
  decryptPaidText,
  encryptPaidText,
  parseAmount,
} = require("../payment-utils");

test("accepts supported currencies and valid minor-unit amounts", () => {
  assert.equal(parseAmount(100, "usd"), 100);
  assert.equal(parseAmount(2500, "eur"), 2500);
  assert.equal(parseAmount(100000000, "gbp"), 100000000);
  assert.throws(() => parseAmount(99, "usd"), /between 1.00/);
  assert.throws(() => parseAmount(101, "cad"), /Choose USD, EUR, or GBP/);
  assert.throws(() => parseAmount(100.5, "usd"), /between 1.00/);
});

test("calculates the configured 15 percent application fee in minor units", () => {
  assert.equal(calculatePlatformFee(100, 1500), 15);
  assert.equal(calculatePlatformFee(999, 1500), 150);
});

test("encrypts paid text and authenticates post, creator, currency, and price", () => {
  const key = crypto.randomBytes(32);
  const data = {
    ...encryptPaidText(key, "post-1", "creator-1", "usd", 499, "Members-only content"),
    ownerUid: "creator-1",
    currency: "usd",
    priceMinor: 499,
  };

  assert.equal(data.ciphertext.includes("Members-only content"), false);
  assert.equal(decryptPaidText(key, "post-1", data), "Members-only content");
  assert.throws(() => decryptPaidText(key, "post-2", data));
  assert.throws(() => decryptPaidText(key, "post-1", {...data, priceMinor: 500}));
});
