const keyOf = ({ productName, description }) => JSON.stringify([
	String(productName || '').trim(), String(description || '').trim(),
]);

const deliveredOrderLines = (order, delivery) => {
	const matched = new Map();
	for (const item of delivery.items || []) {
		const quantity = Number(item.deliveredQty);
		if (!quantity) continue;
		const matching = order.products.flatMap((product, index) => keyOf(product) === keyOf(item) ? [index] : []);
		const index = item.orderLine ?? (matching.length === 1 ? matching[0] : -1);
		const product = order.products[index];
		if (!product || keyOf(product) !== keyOf(item) || !Number.isFinite(quantity) || quantity < 0 || matched.has(index)) {
			throw new Error('Match each delivered item to a unique approved order line');
		}
		if (quantity > product.quantity) throw new Error('Delivered quantity exceeds the approved quantity');
		matched.set(index, { ...product.toObject?.() || product, quantity, orderLine: index });
	}
	if (!matched.size) throw new Error('At least one item must have a delivered quantity');
	return [...matched.values()];
};

const remainingDeliveryQuantities = (order, deliveries) => {
	const remaining = order.products.map((line) => line.quantity);
	for (const delivery of deliveries) {
		for (const line of deliveredOrderLines(order, delivery)) {
			remaining[line.orderLine] -= line.quantity;
		}
	}
	return remaining.map((quantity) => Math.round(quantity * 1e8) / 1e8);
};

module.exports = { deliveredOrderLines, remainingDeliveryQuantities, keyOf };
