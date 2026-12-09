const mongoose = require('mongoose');
const ChartOfAccount = require('../models/ChartOfAccount');
const JournalEntry = require('../models/JournalEntry');
const JournalLine = require('../models/JournalLine');
const JournalPostingFailure = require('../models/JournalPostingFailure');
const Payment = require('../models/Payment');
const VendorBill = require('../models/VendorBill');
const PartyBalance = require('../models/PartyBalance');
const Invoice = require('../models/Invoice');
const Account = require('../models/Account');
const Vendor = require('../models/Vendors');
const POToVendor = require('../models/POToVendor');
const getNextSequence = require('../lib/getNextSequence');
const { parseListQuery, sendPage, paginate } = require('../lib/listQuery');
const {
	ensureChartOfAccounts,
	findPostedJournal,
	persistJournal,
	postVendorBill,
	reverseVendorBill,
	postPayment,
	reversePayment,
	retrySource,
	recordFailure,
	fxRate,
	round2,
} = require('../lib/ledger/postingService');
const { getAccountByCode } = require('../lib/ledger/seedChartOfAccounts');

const CASH_CODES = ['1100', '1110', '1120'];
const Order = require('../models/Order');
const Quote = require('../models/Quotes');
const { paidByDocument, invoiceAdjustmentsByDocument } = require('../lib/ledger/allocations');
const normalizedRef = (value) => typeof value === 'string' ? value.trim().toUpperCase() : '';
const validRate = (currency, rate) => currency === 'PKR' || (currency === 'USD' && Number.isFinite(Number(rate)) && Number(rate) > 1);
const financeError = (res, error, fallback) => res.status(error.http || (error.code === 11000 ? 409 : error.name === 'ValidationError' || error.name === 'CastError' ? 422 : 500)).json({
	success: false, msg: error.code === 11000 ? 'This reference is already recorded' : error.http || ['ValidationError', 'CastError'].includes(error.name) ? error.message : fallback,
});

const listChart = async (req, res) => {
	try {
		await ensureChartOfAccounts(req.user.id);
		const data = await ChartOfAccount.find({ isActive: true }).sort({ code: 1 });
		return res.json({ success: true, data });
	} catch (error) {
		console.error(error);
		return res.status(500).json({ success: false, msg: 'Failed to load chart of accounts' });
	}
};

const seedChart = async (req, res) => {
	try {
		await ensureChartOfAccounts(req.user.id);
		const data = await ChartOfAccount.find({ isActive: true }).sort({ code: 1 });
		return res.json({ success: true, msg: 'Chart of accounts is ready', data });
	} catch (error) {
		console.error(error);
		return res.status(500).json({ success: false, msg: 'Failed to seed chart of accounts' });
	}
};

const partyLedger = async (req, res, partyType) => {
	try {
		const { id } = req.params;
		if (!mongoose.Types.ObjectId.isValid(id)) {
			return res.status(400).json({ success: false, msg: 'Invalid party' });
		}
		const currency = req.query.currency === 'USD' ? 'USD' : 'PKR';
		const filter = {
			partyType,
			partyId: id,
			status: 'posted',
			currency,
		};
		if (req.query.from || req.query.to) {
			filter.date = {};
			if (req.query.from) filter.date.$gte = new Date(req.query.from);
			if (req.query.to) filter.date.$lte = new Date(req.query.to);
		}
		const lines = await JournalLine.find(filter)
			.sort({ date: 1, _id: 1 })
			.populate('ledgerAccount', 'code name');
		let running = 0;
		const data = lines.map((line) => {
			running = round2(
				partyType === 'customer'
					? running + line.debit - line.credit
					: running + line.credit - line.debit
			);
			return { ...line.toObject(), runningBalance: running };
		});
		const snapshot = await PartyBalance.findOne({ partyType, partyId: id, currency });
		const party =
			partyType === 'customer'
				? await Account.findById(id).select('accountName')
				: await Vendor.findById(id).select('name code');
		return res.json({
			success: true,
			data,
			party,
			totals: snapshot || {
				debitTotal: data.reduce((s, l) => s + l.debit, 0),
				creditTotal: data.reduce((s, l) => s + l.credit, 0),
				balance: running,
				currency,
			},
		});
	} catch (error) {
		console.error(error);
		return res.status(500).json({ success: false, msg: 'Failed to load ledger' });
	}
};

const listJournals = async (req, res) => {
	try {
		const { page, limit } = parseListQuery(req);
		const filter = {};
		if (req.query.status) filter.status = req.query.status;
		if (req.query.sourceType) filter.sourceType = req.query.sourceType;
		const result = await paginate(JournalEntry, {
			filter,
			page,
			limit,
			populate: [
				{ path: 'postedBy', select: 'name' },
				{ path: 'createdBy', select: 'name' },
			],
		});
		return sendPage(res, result.data, result);
	} catch (error) {
		console.error(error);
		return res.status(500).json({ success: false, msg: 'Failed to load journals' });
	}
};

const getJournal = async (req, res) => {
	try {
		const entry = await JournalEntry.findById(req.params.id)
			.populate('postedBy', 'name')
			.populate('createdBy', 'name');
		if (!entry) return res.status(404).json({ success: false, msg: 'Journal not found' });
		const lines = await JournalLine.find({ journalEntry: entry._id })
			.sort({ lineNo: 1 })
			.populate('ledgerAccount', 'code name');
		return res.json({ success: true, data: { entry, lines } });
	} catch (error) {
		return res.status(500).json({ success: false, msg: 'Failed to load journal' });
	}
};

const createManualJournal = async (req, res) => {
	try {
		await ensureChartOfAccounts(req.user.id);
		const { date, currency = 'PKR', fxRateToPKR, narration, lines = [], sourceType = 'manual' } = req.body;
		if (!['manual', 'opening'].includes(sourceType)) {
			return res.status(400).json({ success: false, msg: 'Only manual or opening journals can be created here' });
		}
		if (!narration || !Array.isArray(lines) || lines.length < 2) {
			return res.status(400).json({ success: false, msg: 'Narration and at least two lines are required' });
		}
		const resolved = [];
		for (const line of lines) {
			const account = line.ledgerAccountCode
				? await getAccountByCode(line.ledgerAccountCode)
				: await ChartOfAccount.findById(line.ledgerAccount);
			if (!account) {
				return res.status(400).json({ success: false, msg: 'Invalid ledger account on a line' });
			}
			resolved.push({
				ledgerAccount: account._id,
				partyType: line.partyType || 'none',
				partyId: line.partyId,
				debit: line.debit,
				credit: line.credit,
				narration: line.narration,
			});
		}
		const sourceId = new mongoose.Types.ObjectId();
		const entry = await persistJournal({
			sourceType,
			sourceId,
			date: date ? new Date(date) : new Date(),
			currency,
			fxRateToPKR: fxRate(currency, fxRateToPKR),
			narration,
			lines: resolved,
			userId: req.user.id,
		});
		return res.status(201).json({ success: true, data: entry });
	} catch (error) {
		console.error(error);
		return res.status(400).json({ success: false, msg: error.message || 'Failed to post journal' });
	}
};

const listPayments = async (req, res) => {
	try {
		const { page, limit } = parseListQuery(req);
		const filter = {};
		if (req.query.status) filter.status = req.query.status;
		if (req.query.direction) filter.direction = req.query.direction;
		const result = await paginate(Payment, {
			filter,
			page,
			limit,
			populate: [
				{ path: 'createdBy', select: 'name' },
				{ path: 'postedBy', select: 'name' },
			],
		});
		return sendPage(res, result.data, result);
	} catch (error) {
		return res.status(500).json({ success: false, msg: 'Failed to load payments' });
	}
};

const listAllocatableDocuments = async (req, res) => {
	try {
		const { partyId, direction, currency = 'PKR' } = req.query;
		if (!mongoose.isValidObjectId(partyId) || !['inbound', 'outbound'].includes(direction) || !['PKR', 'USD'].includes(currency)) {
			return res.status(400).json({ msg: 'Select a party, direction and currency' });
		}
		const inbound = direction === 'inbound';
		let documents;
		if (inbound) {
			const quotes = await Quote.distinct('_id', { account: partyId });
			const orders = await Order.distinct('_id', { finalQuote: { $in: quotes } });
			documents = await Invoice.find({ order: { $in: orders }, status: 'Issued', currency, isActive: true })
				.select('invoiceNumber grandTotal dueDate').sort({ dueDate: 1 }).lean();
		} else {
			documents = await VendorBill.find({ vendor: partyId, status: 'posted', currency, isActive: true })
				.select('billNumber vendorBillRef grandTotal dueDate').sort({ dueDate: 1 }).lean();
		}
		const ids = documents.map((doc) => doc._id);
		const [paid, adjusted] = await Promise.all([
			paidByDocument(inbound ? 'invoice' : 'vendor_bill', ids), inbound ? invoiceAdjustmentsByDocument(ids) : new Map(),
		]);
		return res.json({ data: documents.map((doc) => ({
			...doc, balanceDue: round2(doc.grandTotal + (adjusted.get(String(doc._id)) || 0) - (paid.get(String(doc._id)) || 0)),
		})).filter((doc) => doc.balanceDue > 0) });
	} catch (error) { return financeError(res, error, 'Could not load outstanding documents'); }
};

const createPayment = async (req, res) => {
	let payment;
	try {
		const { direction, partyId, method = 'bank', cashAccountCode = '1110', date, amount,
			currency = 'PKR', fxRateToPKR, bankReference, chequeNumber, notes, allocations, post = false } = req.body;
		const value = round2(amount);
		const reference = normalizedRef(method === 'cheque' ? chequeNumber : bankReference);
		const cashCurrency = cashAccountCode === '1120' ? 'USD' : 'PKR';
		if (!['inbound', 'outbound'].includes(direction) || !mongoose.isValidObjectId(partyId) ||
			!CASH_CODES.includes(cashAccountCode) || !['bank', 'cash', 'cheque', 'online'].includes(method) ||
			currency !== cashCurrency || !validRate(currency, fxRateToPKR) || !Number.isFinite(value) || value <= 0 ||
			(method === 'cash') !== (cashAccountCode === '1100') ||
			!reference || reference.length > 100 || !Array.isArray(allocations) || !allocations.length) {
			return res.status(422).json({ msg: 'Enter a party, matching bank currency, exchange rate, unique reference and full document allocations' });
		}
		const transactionKey = [cashAccountCode, direction, reference].join(':');
		const legacy = await Payment.exists({
			status: { $ne: 'void' }, cashAccountCode, direction, transactionKey: { $exists: false },
			[method === 'cheque' ? 'chequeNumber' : 'bankReference']: reference,
		}).collation({ locale: 'en', strength: 2 });
		if (legacy) return res.status(409).json({ msg: 'This payment reference is already recorded' });
		const inbound = direction === 'inbound';
		const seq = await getNextSequence(inbound ? 'receipt' : 'vendor_payment');
		payment = await Payment.create({
			paymentNumber: `${inbound ? 'RCP' : 'PAY'}-${String(seq).padStart(5, '0')}`,
			direction, partyType: inbound ? 'customer' : 'vendor', partyId, method, cashAccountCode,
			date: date ? new Date(date) : new Date(), amount: value, currency, fxRateToPKR: fxRate(currency, fxRateToPKR),
			bankReference, chequeNumber, transactionKey, notes, allocations, unallocatedAmount: 0, createdBy: req.user.id,
		});
		if (post) await postPayment(payment._id, req.user.id);
		return res.status(201).json({ success: true, data: await Payment.findById(payment._id) });
	} catch (error) {
		if (payment && error.http) await Payment.deleteOne({ _id: payment._id, status: 'draft' });
		if (payment && !error.http) {
			await recordFailure({ sourceType: 'payment', sourceId: payment._id, action: 'payment_post', error, userId: req.user.id });
			return res.status(503).json({ msg: 'Payment draft saved. Check posting status or retry from the payment screen.', paymentId: payment._id });
		}
		return financeError(res, error, 'Failed to create payment');
	}
};

const postPaymentHandler = async (req, res) => {
	try {
		const journal = await postPayment(req.params.id, req.user.id);
		return res.json({ success: true, journal, data: await Payment.findById(req.params.id) });
	} catch (error) { return financeError(res, error, 'Failed to post payment'); }
};

const voidPaymentHandler = async (req, res) => {
	try {
		await reversePayment(req.params.id, req.user.id);
		return res.json({ success: true, data: await Payment.findById(req.params.id) });
	} catch (error) { return financeError(res, error, 'Failed to void payment'); }
};

const listVendorBills = async (req, res) => {
	try {
		const { page, limit } = parseListQuery(req);
		const filter = { isActive: true };
		if (req.query.status) filter.status = req.query.status;
		if (req.query.vendor) filter.vendor = req.query.vendor;
		const result = await paginate(VendorBill, {
			filter,
			page,
			limit,
			populate: [
				{ path: 'vendor', select: 'name code' },
				{ path: 'poToVendor', select: 'poToNumber subject' },
				{ path: 'createdBy', select: 'name' },
			],
		});
		return sendPage(res, result.data, result);
	} catch (error) {
		return res.status(500).json({ success: false, msg: 'Failed to load vendor bills' });
	}
};

const createVendorBill = async (req, res) => {
	let bill;
	try {
		const { vendor, poToVendor, order, quote, vendorBillRef, billDate, dueDate, currency = 'PKR',
			fxRateToPKR, lines = [], description, post = false } = req.body;
		const reference = normalizedRef(vendorBillRef);
		if (!mongoose.isValidObjectId(vendor) || !reference || reference.length > 100 || !validRate(currency, fxRateToPKR)) {
			return res.status(422).json({ msg: 'Enter a vendor, supplier invoice reference and valid currency or exchange rate' });
		}
		if (!(await Vendor.exists({ _id: vendor, isActive: { $ne: false } }))) return res.status(404).json({ msg: 'Vendor not found' });
		const legacy = await VendorBill.exists({ vendor, vendorBillRef: reference, supplierInvoiceKey: { $exists: false } }).collation({ locale: 'en', strength: 2 });
		if (legacy) return res.status(409).json({ msg: 'This supplier invoice reference is already recorded' });
		let po;
		if (poToVendor) {
			po = await POToVendor.findOne({ _id: poToVendor, vendor, isActive: true });
			if (!po || (order && String(po.Order) !== String(order)) || (quote && String(po.refQuote) !== String(quote))) {
				return res.status(422).json({ msg: 'Vendor or order does not match the purchase order' });
			}
			if (await VendorBill.exists({ poToVendor, isActive: true, status: { $ne: 'cancelled' } })) {
				return res.status(409).json({ msg: 'This purchase order already has a vendor bill' });
			}
		}
		const source = po && !lines.length ? po.products : lines;
		if (!Array.isArray(source) || !source.length || source.some((line) => !line?.productName?.trim?.() ||
			!Number.isFinite(Number(line.quantity)) || Number(line.quantity) < 1 ||
			line.listPrice == null || line.listPrice === '' || !Number.isFinite(Number(line.listPrice)) || Number(line.listPrice) < 0)) {
			return res.status(422).json({ msg: 'Enter valid products, quantities, and unit prices' });
		}
		const billLines = source.map((line) => {
			const amount = round2(Number(line.quantity) * Number(line.listPrice));
			return { productName: line.productName.trim(), quantity: Number(line.quantity), listPrice: Number(line.listPrice), amount, total: amount };
		});
		const suppliedTotalMismatch = source.some((line, index) => !po && line.total != null && round2(line.total) !== billLines[index].amount);
		if (suppliedTotalMismatch) return res.status(422).json({ msg: 'Line totals must equal quantity multiplied by unit price' });
		const terms = (items) => items.map((line) => JSON.stringify([line.productName.trim(), Number(line.quantity), round2(line.listPrice)])).sort();
		if (po && JSON.stringify(terms(billLines)) !== JSON.stringify(terms(po.products))) {
			return res.status(422).json({ msg: 'Vendor bill quantities and prices must match the purchase order' });
		}
		const subtotal = round2(billLines.reduce((sum, line) => sum + line.amount, 0));
		const grandTotal = po ? round2(po.grandTotal) : subtotal;
		if (grandTotal <= 0 || (po && round2(po.subTotal) !== subtotal)) return res.status(422).json({ msg: 'Vendor bill amount does not reconcile' });

		const seq = await getNextSequence('vendor_bill');
		bill = await VendorBill.create({
			billNumber: `BILL-${String(seq).padStart(5, '0')}`, vendor, poToVendor, order: po?.Order || order,
			quote: po?.refQuote || quote, vendorBillRef: reference, supplierInvoiceKey: `${vendor}:${reference}`,
			purchaseOrderKey: po ? String(po._id) : undefined,
			billDate: billDate ? new Date(billDate) : new Date(), dueDate: dueDate ? new Date(dueDate) : undefined,
			currency, fxRateToPKR: fxRate(currency, fxRateToPKR), lines: billLines, subtotal, grandTotal, description, createdBy: req.user.id,
		});
		if (post) await postVendorBill(bill._id, req.user.id);
		return res.status(201).json({ success: true, data: await VendorBill.findById(bill._id).populate('vendor', 'name code') });
	} catch (error) {
		if (bill && !error.http) {
			await recordFailure({ sourceType: 'vendor_bill', sourceId: bill._id, action: 'vendor_bill_post', error, userId: req.user.id });
			return res.status(503).json({ msg: 'Vendor bill draft saved. Check posting status before retrying.', billId: bill._id });
		}
		return financeError(res, error, 'Failed to create vendor bill');
	}
};

const postVendorBillHandler = async (req, res) => {
	try {
		const journal = await postVendorBill(req.params.id, req.user.id);
		return res.json({ success: true, journal, data: await VendorBill.findById(req.params.id) });
	} catch (error) { return financeError(res, error, 'Failed to post vendor bill'); }
};

const cancelVendorBillHandler = async (req, res) => {
	try {
		await reverseVendorBill(req.params.id, req.user.id);
		return res.json({ success: true, data: await VendorBill.findById(req.params.id) });
	} catch (error) { return financeError(res, error, 'Failed to cancel vendor bill'); }
};

const listFailedPostings = async (req, res) => {
	try {
		const { page, limit } = parseListQuery(req);
		const filter = {};
		if (req.query.status && req.query.status !== 'all') filter.status = req.query.status;
		else if (!req.query.status) filter.status = 'open';
		const result = await paginate(JournalPostingFailure, {
			filter,
			page,
			limit,
			sort: { updatedAt: -1 },
			populate: [
				{ path: 'createdBy', select: 'name' },
				{ path: 'resolvedBy', select: 'name' },
				{ path: 'journalEntry', select: 'entryNumber status' },
			],
		});
		return sendPage(res, result.data, result);
	} catch (error) {
		return res.status(500).json({ success: false, msg: 'Failed to load posting failures' });
	}
};

const listUnpostedInvoices = async (req, res) => {
	try {
		const issued = await Invoice.find({ isActive: true, status: 'Issued' })
			.select('invoiceNumber grandTotal currency issuedAt order status')
			.populate({
				path: 'order',
				select: 'orderNumber finalQuote',
				populate: {
					path: 'finalQuote',
					select: 'account',
					populate: { path: 'account', select: 'accountName' },
				},
			})
			.sort({ issuedAt: -1 })
			.limit(500)
			.lean();
		const ids = issued.map((inv) => inv._id);
		const posted = await JournalEntry.find({
			sourceType: 'invoice',
			sourceId: { $in: ids },
			status: 'posted',
		})
			.select('sourceId entryNumber')
			.lean();
		const postedMap = new Map(posted.map((row) => [String(row.sourceId), row]));
		const failures = await JournalPostingFailure.find({
			sourceType: 'invoice',
			sourceId: { $in: ids },
		})
			.select('sourceId status lastError retryCount lastAttemptAt')
			.lean();
		const failureMap = new Map(failures.map((row) => [String(row.sourceId), row]));
		const data = issued
			.filter((inv) => !postedMap.has(String(inv._id)))
			.map((inv) => ({
				...inv,
				postingFailure: failureMap.get(String(inv._id)) || null,
			}));
		return res.json({
			success: true,
			data,
			totals: {
				issuedScanned: issued.length,
				missingJournals: data.length,
			},
		});
	} catch (error) {
		console.error(error);
		return res.status(500).json({ success: false, msg: 'Failed to load unposted invoices' });
	}
};

const retryPosting = async (req, res) => {
	try {
		const { sourceType, sourceId } = req.body || {};
		if (!sourceType || !sourceId) {
			return res.status(400).json({ success: false, msg: 'sourceType and sourceId are required' });
		}
		const journal = await retrySource({
			sourceType,
			sourceId,
			userId: req.user.id,
		});
		return res.json({
			success: true,
			msg: journal ? 'Posting retried' : 'Nothing to post',
			data: journal,
		});
	} catch (error) {
		console.error(error);
		if (req.body?.sourceType && req.body?.sourceId) {
			await recordFailure({
				sourceType: req.body.sourceType,
				sourceId: req.body.sourceId,
				action: req.body.action || 'issue',
				error,
				userId: req.user.id,
			});
		}
		return res.status(400).json({ success: false, msg: error.message || 'Retry failed' });
	}
};

module.exports = {
	listChart,
	seedChart,
	partyLedger,
	listJournals,
	getJournal,
	createManualJournal,
	listPayments,
	listAllocatableDocuments,
	createPayment,
	postPaymentHandler,
	voidPaymentHandler,
	listVendorBills,
	createVendorBill,
	postVendorBillHandler,
	cancelVendorBillHandler,
	listFailedPostings,
	listUnpostedInvoices,
	retryPosting,
};
