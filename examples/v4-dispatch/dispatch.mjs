import { shippingLabels } from './manifest.mjs';

let packages = 0;
let digest = 0;
for (let depot = 0; depot < 48; depot++) {
  const size = depot < 12 ? 9 + depot : 3600 + depot;
  const orders = Array.from({ length: size }, (_, i) => ({
    number: depot * 10000 + i,
    zone: ['NW', 'SW', 'NE', 'SE'][(depot + i) % 4],
    paid: (i + depot) % 5 !== 0,
    units: (i * 3 + depot) % 17,
  }));
  const labels = shippingLabels(orders);
  packages += labels.length;
  for (const label of labels)
    for (let i = 0; i < label.length; i++) digest = (Math.imul(digest, 33) + label.charCodeAt(i)) >>> 0;
}
console.log(JSON.stringify({ packages, digest }));
