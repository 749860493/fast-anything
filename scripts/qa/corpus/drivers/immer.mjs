import { produce } from './src/immer.ts';
let inventory = {
  items: Array.from({ length: 1400 }, (_, i) => ({ id: i, quantity: i % 8, visible: true })),
  revision: 0,
};
for (let i = 0; i < 2000; i++) {
  inventory = produce(inventory, (draft) => {
    const row = draft.items[(17 * i) % 1400];
    row.quantity++;
    row.visible = row.quantity % 2 === 0;
    draft.revision++;
  });
}
console.log(
  inventory.revision,
  inventory.items.reduce((s, p) => s + (p.visible ? p.quantity : 0), 0),
);
