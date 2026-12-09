const { round2 } = require('./tax');

const amountFields = [
	'valueSalesExcludingST', 'fixedNotifiedValueOrRetailPrice', 'salesTaxApplicable',
	'salesTaxWithheldAtSource', 'extraTax', 'furtherTax', 'fedPayable', 'discount',
];

const buildNotePayload = ({ original, originalIrn, invoiceDate, reason, reasonRemarks, lines, sandbox }) => {
	if (!original?.items?.length || !originalIrn) throw new Error('The original FBR payload and IRN are required');
	if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 100) throw new Error('Enter the PRAL note reason');
	const remarks = typeof reasonRemarks === 'string' ? reasonRemarks.trim() : '';
	if ((/^others$/i.test(reason.trim()) && !remarks) || remarks.length > 500) {
		throw new Error('Enter reason remarks for Others, up to 500 characters');
	}
	if (!Array.isArray(lines) || !lines.length || lines.length > original.items.length) {
		throw new Error('Select at least one item from the original invoice');
	}

	const seen = new Set();
	const items = lines.map(({ index, quantity } = {}) => {
		const item = Number.isInteger(index) && original.items[index];
		const qty = Number(quantity);
		if (!item || seen.has(index) || !Number.isFinite(qty) || qty <= 0 || qty > item.quantity) {
			throw new Error('Each note quantity must be positive and within its original invoice line');
		}
		seen.add(index);
		const line = { ...item, quantity: qty };
		for (const field of amountFields) {
			line[field] = item[field] === '' ? '' : round2(Number(item[field] || 0) * qty / item.quantity);
		}
		line.totalValues = round2(line.valueSalesExcludingST + line.salesTaxApplicable + Number(line.extraTax) + line.furtherTax + line.fedPayable);
		if (line.valueSalesExcludingST <= 0) throw new Error('The note line amount must round to at least one paisa');
		return line;
	});

	const { scenarioId, ...sourceHeader } = original;
	if (sandbox && !scenarioId) throw new Error('The original sandbox invoice is missing its scenario ID');
	return {
		...sourceHeader,
		invoiceType: 'Debit Note',
		invoiceDate,
		invoiceRefNo: originalIrn,
		reason: reason.trim(),
		...(remarks ? { reasonRemarks: remarks } : {}),
		...(sandbox ? { scenarioId } : {}),
		items,
	};
};

module.exports = { buildNotePayload };
