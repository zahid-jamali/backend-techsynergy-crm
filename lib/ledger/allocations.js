const mongoose = require('mongoose');
const Invoice = require('../../models/Invoice');
const Order = require('../../models/Order');
const Quote = require('../../models/Quotes');
const VendorBill = require('../../models/VendorBill');
const Payment = require('../../models/Payment');
const InvoiceAdjustment = require('../../models/InvoiceAdjustment');
const JournalEntry = require('../../models/JournalEntry');

const money = (n) => Math.round(Number(n) * 100) / 100;
const allocationError = (message) => Object.assign(new Error(message), { http: 422 });

const paidByDocument = async (type, ids, session = null) => {
	if (!ids.length) return new Map();
	const objectIds = ids.map((id) => new mongoose.Types.ObjectId(String(id)));
	const rows = await Payment.aggregate([
		{ $match: { status: 'posted', journalEntry: { $type: 'objectId' }, 'allocations.documentId': { $in: objectIds } } },
		{ $unwind: '$allocations' },
		{ $match: { 'allocations.documentType': type, 'allocations.documentId': { $in: objectIds } } },
		{ $group: { _id: '$allocations.documentId', amount: { $sum: '$allocations.amount' } } },
	]).session(session);
	return new Map(rows.map(({ _id, amount }) => [String(_id), money(amount)]));
};

const invoiceAdjustmentsByDocument = async (ids, session = null) => {
	if (!ids.length) return new Map();
	const rows = await InvoiceAdjustment.aggregate([
		{ $match: { invoice: { $in: ids.map((id) => new mongoose.Types.ObjectId(String(id))) } } },
		{ $group: { _id: '$invoice', amount: { $sum: { $cond: [{ $eq: ['$type', 'credit'] }, { $multiply: ['$grandTotal', -1] }, '$grandTotal'] } } } },
	]).session(session);
	return new Map(rows.map((row) => [String(row._id), money(row.amount)]));
};

const checkPaymentAllocations = async (payment, session) => {
	const inbound = payment.direction === 'inbound';
	const type = inbound ? 'invoice' : 'vendor_bill';
	const model = inbound ? Invoice : VendorBill;
	const status = inbound ? 'Issued' : 'posted';
	const allocations = payment.allocations || [];
	const ids = allocations.map(({ documentId }) => String(documentId));
	if (!ids.length || new Set(ids).size !== ids.length || allocations.some((line) => line.documentType !== type) ||
		money(allocations.reduce((sum, line) => sum + line.amount, 0)) !== payment.amount) {
		throw allocationError('Allocate the full payment once across the correct issued invoices or posted vendor bills');
	}
	for (const id of ids.sort()) {
		const doc = await model.findOneAndUpdate(
			{ _id: id, isActive: true, status, currency: payment.currency },
			{ $inc: { allocationVersion: 1 } },
			{ session, new: true, timestamps: false }
		);
		if (!doc) throw allocationError('The allocated document is unavailable or uses a different currency');
		let party = doc.vendor;
		if (inbound) {
			const order = await Order.findById(doc.order).select('finalQuote').session(session);
			const quote = order && await Quote.findById(order.finalQuote).select('account').session(session);
			party = quote?.account;
		}
		if (String(party) !== String(payment.partyId)) throw allocationError('The allocated document belongs to another party');
		if (!(await JournalEntry.exists({ sourceType: type, sourceId: id, status: 'posted' }).session(session))) {
			throw allocationError('Post the allocated document to the ledger before recording a payment');
		}
		const paid = (await paidByDocument(type, [id], session)).get(id) || 0;
		const adjustment = inbound ? (await invoiceAdjustmentsByDocument([id], session)).get(id) || 0 : 0;
		const amount = allocations.find((line) => String(line.documentId) === id).amount;
		if (money(paid + amount) > money(doc.grandTotal + adjustment)) throw allocationError('Allocation exceeds the remaining document balance');
	}
};

module.exports = { paidByDocument, invoiceAdjustmentsByDocument, checkPaymentAllocations, allocationError };
