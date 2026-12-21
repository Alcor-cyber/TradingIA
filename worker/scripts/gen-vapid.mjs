// Génère une paire de clés VAPID pour les notifications push.
// Usage : npm run vapid   puis   npx wrangler secret put VAPID_PRIVATE_JWK  (coller la ligne JSON)
import { generateVapidKeys } from '../src/webpush.js';

const { privateJwk, publicKey } = await generateVapidKeys();
console.log('\nClé privée (SECRET — à coller dans `npx wrangler secret put VAPID_PRIVATE_JWK`) :\n');
console.log(JSON.stringify(privateJwk));
console.log('\nClé publique (information, déduite automatiquement par le Worker) :\n');
console.log(publicKey, '\n');
