import { Entity, type Priced } from './base.js';

export class Product extends Entity implements Priced {
  price = 0;

  constructor(id: string, price: number) {
    super(id);
    this.price = price;
  }

  describe(): string {
    return super.describe() + ` @ ${this.price}`;
  }

  get label(): string {
    return this.describe().toUpperCase();
  }

  set label(v: string) {
    this.price = v.length;
  }

  static free(id: string): Product {
    return new Product(id, 0);
  }

  async *stream(count = 3): AsyncGenerator<number> {
    for (let i = 0; i < count; i++) yield i;
  }

  private secret() {
    return 42;
  }
}

export function discount(p: Product, pct?: number, ...rest: number[]): number {
  return p.price * (1 - (pct ?? 0));
}
