// Emit one shipping label per paid package, preserving warehouse order.
export function shippingLabels(orders) {
  return orders.reduce((labels, order) => {
    if (!order.paid || order.units < 1) return labels;
    return [...labels, order.zone + '-' + order.number + '-' + order.units];
  }, []);
}
