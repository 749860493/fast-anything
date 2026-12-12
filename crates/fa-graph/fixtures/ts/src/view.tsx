import React from 'react';
import { Product } from './models';

export const Card = ({ product }: { product: Product }) => {
  const label = product.label;
  return <div className="card">{label}</div>;
};

export default function List({ items }: { items: Product[] }) {
  return <ul>{items.map((i) => <li key={i.id}>{i.describe()}</li>)}</ul>;
}
