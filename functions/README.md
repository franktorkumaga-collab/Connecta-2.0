# Connecta creator payments

This service uses Stripe Connect Express and Checkout for creator tips and paid-text-post unlocks. Connecta keeps a 15% application fee; Stripe's processing fees are separate. Paid text is encrypted on the server and only returned to its author or to a buyer with a verified, completed Stripe Checkout Session.

## Configure and deploy

1. Confirm the Firebase project uses the Blaze plan and use the Stripe platform account registered in the same country as `STRIPE_PLATFORM_COUNTRY`. Connect Express availability and cross-border transfers depend on Stripe's current country support.
2. Copy `functions/.env.example` to `functions/.env.connecta-e002a`, set `CONNECTA_APP_URL` to the exact HTTPS URL of the deployed HTML page, and set `STRIPE_PLATFORM_COUNTRY` to the Stripe platform account's two-letter country code. Do not commit the copied env file.
3. In the existing Firestore rules, deny client reads and writes for server-managed payment data:

   ```text
   match /paidContent/{postId} {
     allow read, write: if false;
   }
   match /users/{uid}/paidPosts/{postId} {
     allow read, write: if false;
   }
   match /tips/{tipId} {
     allow read, write: if false;
   }
   ```

   Merge these rules into the project's existing rules instead of replacing unrelated access rules. Check for broad wildcard grants, because Firestore combines matching `allow` rules permissively. Paid text is encrypted server-side as an additional confidentiality safeguard.
4. Add the Stripe webhook URL `https://us-central1-connecta-e002a.cloudfunctions.net/stripeWebhook` in Stripe for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, and `charge.refunded`, then set the Stripe secret, webhook signing secret, and a 32-byte base64 encryption key:

   ```sh
   firebase functions:secrets:set STRIPE_SECRET_KEY
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
   openssl rand -base64 32
   firebase functions:secrets:set PAID_CONTENT_KEY
   ```

   Use Stripe test keys first. Preserve the `PAID_CONTENT_KEY` securely; changing it without re-encrypting stored posts makes existing paid content unreadable.
5. Install and deploy the functions:

   ```sh
   cd functions
   npm ci
   cd ..
   firebase deploy --only functions
   ```

6. The site calls Firebase Functions in `us-central1`. Deploy the updated HTML to the HTTPS URL configured above. Creator onboarding, tips, and paid-post purchases will work after functions and Stripe secrets are configured.

The first version supports USD, EUR, and GBP, and paid posts contain text (the post teaser and any attached photo remain public). Do not place secrets in the HTML or client-side Firebase configuration.
