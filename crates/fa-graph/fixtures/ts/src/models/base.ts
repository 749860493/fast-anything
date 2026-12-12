export abstract class Entity {
  constructor(public readonly id: string) {}

  describe(): string {
    return `entity ${this.id}`;
  }

  static create<T extends Entity>(this: new (id: string) => T, id: string): T {
    return new this(id);
  }
}

export interface Priced {
  price: number;
}
