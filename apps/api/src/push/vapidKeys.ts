/** Print a fresh VAPID key pair for Web Push: `npm run vapid -w @chatforge/api`, then set the three variables. */
import { generateVapidKeys } from './webpush';

const { publicKey, privateKey } = generateVapidKeys();
// eslint-disable-next-line no-console
console.log(`VAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${privateKey}\nVAPID_SUBJECT=mailto:you@example.com`);
