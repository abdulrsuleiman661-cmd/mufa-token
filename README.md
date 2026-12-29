# MUFA TOKEN — Phase 1

Responsive React + Vite web app using Firebase Authentication (email/password) and Cloud Firestore.

## Included
- Responsive landing page, registration, login and logout.
- Auth-state protected dashboard.
- Firestore user profile keyed by Firebase Auth UID (`users/{uid}`).
- Unique 10-digit account number reserved atomically in `accountNumbers/{number}`.
- Firestore security rules: users can access only their own profile; account-number reservations cannot be listed, changed or deleted by clients.
- No billing upgrade, hosting deployment, Cloud Functions or Phase 2 features.

## Requirements
- Node.js 20.19+ or 22.12+ and npm.
- Access to Firebase project `mufa-token`.

## Setup
1. In Firebase Console, open project `mufa-token` and register/confirm a **Web app**. Use the existing app ID supplied for this project.
2. Copy `.env.example` to `.env.local`.
3. In Firebase Console → Project settings → General → Your apps → SDK setup and configuration, copy the Web API key into `VITE_FIREBASE_API_KEY`. The API key is public Firebase web configuration, not a service-account credential. Do not put service-account JSON or private keys in this frontend.
4. Confirm the remaining values in `.env.local` match the Firebase Web app configuration. `authDomain`, `storageBucket`, and app values shown in `.env.example` are defaults; use the exact values from the Firebase console if they differ.
5. Firebase Console → Authentication → Get started → Sign-in method → enable **Email/Password**.
6. Firebase Console → Firestore Database → Create database (choose a region appropriate for your users; no billing upgrade is requested). If a database already exists, keep it.
7. Publish the rules in `firestore.rules`: Firebase Console → Firestore Database → Rules, paste the file contents and click Publish. Or, after installing Firebase CLI and signing in, run `firebase deploy --only firestore:rules --project mufa-token`. This publishes rules only; it does not deploy the web app. Do not run this command without reviewing and approving the rules.
8. Install and run locally:
   ```bash
   npm install
   npm run dev
   ```
   Open the local URL printed by Vite.
9. Test registration with a new email, confirm a profile at `users/{Firebase UID}` and matching reservation at `accountNumbers/{10-digit-number}`. Log out, log in again, and confirm the dashboard is protected when signed out.

## Security notes
- Firebase web API keys are designed to be present in browser apps; protect data with Authentication and Firestore Security Rules. Never include service-account keys or Admin SDK credentials in this app.
- Profile creation and account-number reservation use one Firestore transaction. Firestore document IDs make number reservations unique under concurrent registration attempts.
- Firestore rules require the profile and number reservation to be created together using `getAfter()` checks. Do not loosen these rules to `allow read, write: if true`.
- Client-side account number generation is not a source of cryptographic randomness. Uniqueness is enforced by Firestore document reservation; for higher-assurance issuance and abuse prevention, move allocation to a trusted server/Cloud Function in a later approved phase.
- Email verification, password reset, rate limiting, App Check, admin roles, KYC and token balances are not part of Phase 1.

## Tests / current status
The source is scaffolded, but it has not been connected to the live Firebase project or tested against Firestore because the Web API key, Firebase Console access, and a runnable existing project workspace were not provided in this session. Run the setup above, then perform the manual registration/login/rules tests. No billing changes or hosting deployment have been made.
