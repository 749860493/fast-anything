import total, { square as sq, helpers } from './lib/math.js';
import * as models from './models';
import { Product, discount } from './models/index';
import axios from 'axios';

export function run(items: Product[]): number {
  const values = items.map((p) => discount(p, 0.1));
  const first = new Product('a', 1);
  first.describe();
  models.Product.free('b');
  helpers.double(2);
  return total(values) + sq(2);
}
