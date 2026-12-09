const mongoose = require('mongoose');
const JournalEntry = require('../../models/JournalEntry');
const JournalLine = require('../../models/JournalLine');
const JournalPostingFailure = require('../../models/JournalPostingFailure');
const PartyBalance = require('../../models/PartyBalance');
const Invoice = require('../../models/Invoice');
const VendorBill = require('../../models/VendorBill');
const Payment = require('../../models/Payment');
const { checkPaymentAllocations, paidByDocument } = require('./allocations');
const getNextSequence = require('../getNextSequence');
const { ensureChartOfAccounts, getAccountByCode } = require('./seedChartOfAccounts');

const DUPLICATE_KEY = 11000;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const fxRate = (currency, rate) => {
	if (currency === 'PKR') return 1;
	const value = Number(rate);
	return value > 0 ? value : 1;
};

const findPostedJournal = (sourceType, sourceId, session = null) =>
	JournalEntry.findOne({
		sourceType,
		sourceId,
		status: 'posted',
	}).session(session);

const errorMessage = (err) =>
	err?.message || err?.msg || String(err || 'Unknown journal posting error');

const recordFailure = async ({
	sourceType,
	sourceId,
	action,
	error,
	userId,
}) => {
	try {
		await JournalPostingFailure.findOneAndUpdate(
			{ sourceType, sourceId },
			{
				$set: {
					action,
					status: 'open',
					lastError: errorMessage(error),
					errorName: error?.name,
					lastAttemptAt: new Date(),
					createdBy: userId,
				},
				$inc: { retryCount: 1 },
			},
			{ upsert: true, new: true, setDefaultsOnInsert: true }
		);
	} catch (writeErr) {
		console.error('Failed to record journal posting failure:', writeErr);
	}
};

const resolveFailure = async (sourceType, sourceId, userId, journalEntry) => {
	await JournalPostingFailure.findOneAndUpdate(
		{ sourceType, sourceId },
		{
			$set: {
				status: 'resolved',
				resolvedAt: new Date(),
				resolvedBy: userId,
				journalEntry: journalEntry?._id,
				lastError: 'Resolved',
				lastAttemptAt: new Date(),
			},
		}
	);
};

const rebuildPartyBalance = async (partyType, partyId, currency, session = null) => {
	if (!partyType || partyType === 'none' || !partyId) return;
	const [totals] = await JournalLine.aggregate([
		{
			$match: {
				partyType,
				partyId: new mongoose.Types.ObjectId(String(partyId)),
				currency,
				status: 'posted',
			},
		},
		{
			$group: {
				_id: null,
				debitTotal: { $sum: '$debit' },
				creditTotal: { $sum: '$credit' },
				asOf: { $max: '$date' },
			},
		},
	]).session(session);
	const debitTotal = round2(totals?.debitTotal);
	const creditTotal = round2(totals?.creditTotal);
	const balance =
		partyType === 'customer'
			? round2(debitTotal - creditTotal)
			: round2(creditTotal - debitTotal);
	await PartyBalance.findOneAndUpdate(
		{ partyType, partyId, currency },
		{ $set: { debitTotal, creditTotal, balance, asOf: totals?.asOf || new Date() } },
		{ upsert: true, session }
	);
};

const writeJournal = async ({
	sourceType,
	sourceId,
	date,
	currency,
	fxRateToPKR,
	narration,
	lines,
	userId,
}, session) => {
	const existing = await findPostedJournal(sourceType, sourceId, session);
	if (existing) return existing;

	const debitSum = round2(lines.reduce((sum, line) => sum + Number(line.debit || 0), 0));
	const creditSum = round2(lines.reduce((sum, line) => sum + Number(line.credit || 0), 0));
	if (lines.length < 2 || debitSum !== creditSum || debitSum <= 0) {
		throw new Error('Journal is not balanced');
	}
	if (lines.some((line) => line.amountPKR !== undefined)) {
		if (lines.some((line) => !Number.isFinite(line.amountPKR) || line.amountPKR < 0) ||
			round2(lines.filter((line) => line.debit > 0).reduce((sum, line) => sum + line.amountPKR, 0)) !==
			round2(lines.filter((line) => line.credit > 0).reduce((sum, line) => sum + line.amountPKR, 0))) {
			throw new Error('Journal does not balance in PKR');
		}
	}
	for (const line of lines) {
		const debit = Number(line.debit || 0);
		const credit = Number(line.credit || 0);
		if (!Number.isFinite(debit) || !Number.isFinite(credit) ||
			debit < 0 || credit < 0 || (debit > 0) === (credit > 0)) {
			throw new Error('Each journal line must have a positive debit or credit');
		}
		if (line.partyType && line.partyType !== 'none' && !line.partyId) {
			throw new Error('Party is required on party ledger lines');
		}
	}

	const seq = await getNextSequence('journal', session);
	const entryNumber = `JV-${String(seq).padStart(5, '0')}`;
	const rate = fxRate(currency, fxRateToPKR);
	const [entry] = await JournalEntry.create([{
		entryNumber, date, currency, fxRateToPKR: rate, status: 'posted', sourceType,
		sourceId, narration, postedAt: new Date(), postedBy: userId, createdBy: userId,
	}], { session });

	const running = { debit: 0, credit: 0 };
	const parties = new Map();
	const rows = lines.map((line, index) => {
		const debit = round2(line.debit);
		const credit = round2(line.credit);
		const side = debit > 0 ? 'debit' : 'credit';
		const previous = running[side];
		running[side] = round2(previous + debit + credit);
		// Allocate rounding on each side so the PKR debits and credits also balance.
		const amountPKR = line.amountPKR ?? round2(round2(running[side] * rate) - round2(previous * rate));
		const partyType = line.partyType || 'none';
		if (partyType !== 'none') {
			parties.set(`${partyType}:${line.partyId}`, { partyType, partyId: line.partyId });
		}
		return {
			journalEntry: entry._id, lineNo: index + 1, ledgerAccount: line.ledgerAccount,
			partyType, partyId: line.partyId || undefined, debit, credit, amountPKR,
			narration: line.narration || narration, date, status: 'posted', sourceType, sourceId,
			entryNumber, currency, fxRateToPKR: rate,
		};
	});
	await JournalLine.insertMany(rows, { session });
	for (const party of parties.values()) {
		await rebuildPartyBalance(party.partyType, party.partyId, currency, session);
	}
	return entry;
};

const persistJournal = async (input) => {
	try {
		return await JournalEntry.db.transaction((session) => writeJournal(input, session));
	} catch (error) {
		if (error.code === DUPLICATE_KEY) {
			const existing = await findPostedJournal(input.sourceType, input.sourceId);
			if (existing) return existing;
		}
		throw error;
	}
};

const reverseJournal = async (entry, userId, reason, session) => {
	if (!entry) return null;
		const original = await JournalEntry.findById(entry._id).session(session);
		if (!original || original.status !== 'posted') {
			return findPostedJournal('reversal', entry._id, session);
		}
		const lines = await JournalLine.find({ journalEntry: original._id }).sort({ lineNo: 1 }).session(session);
		const reversal = await writeJournal({
			sourceType: 'reversal',
			sourceId: original._id,
			date: new Date(),
			currency: original.currency,
			fxRateToPKR: original.fxRateToPKR,
			narration: `Reversal of ${original.entryNumber}${reason ? `: ${reason}` : ''}`,
			userId,
			lines: lines.map((line) => ({
				ledgerAccount: line.ledgerAccount, partyType: line.partyType, partyId: line.partyId,
				debit: line.credit, credit: line.debit, narration: line.narration, amountPKR: line.amountPKR,
			})),
		}, session);

		// Keep both sets of accounting lines in the ledger so they offset each other.
		original.status = 'void';
		original.voidedAt = new Date();
		original.voidedBy = userId;
		original.voidReason = reason;
		original.reversingEntry = reversal._id;
		await original.save({ session });
		return reversal;
};

const voidAndReverse = (entry, userId, reason) =>
	JournalEntry.db.transaction((session) => reverseJournal(entry, userId, reason, session));

const invoiceTaxAmounts = (invoice) => {
	const totals = invoice.totals || {};
	return {
		salesTax: round2(Number(totals.salesTax || 0) + Number(totals.furtherTax || 0) + Number(totals.extraTax || 0)),
		fed: round2(totals.fedPayable),
	};
};

const invoiceRevenue = (invoice) => {
	const { salesTax, fed } = invoiceTaxAmounts(invoice);
	return round2(invoice.grandTotal - salesTax - fed);
};

const loadInvoiceForPosting = (id) =>
	Invoice.findById(id).populate({
		path: 'order',
		populate: {
			path: 'finalQuote',
			select: 'account currency',
			populate: { path: 'account', select: 'accountName' },
		},
	});

const postInvoiceIssued = async (invoiceId, userId) => {
	await ensureChartOfAccounts(userId);
	const invoice = await loadInvoiceForPosting(invoiceId);
	if (!invoice || invoice.status !== 'Issued') {
		throw new Error('Invoice is not in Issued status');
	}
	const existing = await findPostedJournal('invoice', invoice._id);
	if (existing) {
		await resolveFailure('invoice', invoice._id, userId, existing);
		return existing;
	}
	const accountId = invoice.order?.finalQuote?.account?._id || invoice.order?.finalQuote?.account;
	if (!accountId) {
		throw new Error('Cannot post invoice journal: customer account is missing on the quote');
	}
	const amount = round2(invoice.grandTotal);
	if (amount <= 0) {
		throw new Error('Cannot post invoice journal: grandTotal must be greater than 0');
	}
	const revenue = invoiceRevenue(invoice);
	const { salesTax, fed } = invoiceTaxAmounts(invoice);
	if ([revenue, salesTax, fed].some((value) => value < 0)) {
		throw new Error('Invoice values exceed the gross amount or contain negative tax');
	}
	if (invoice.currency === 'USD' && !(invoice.exchangeRate > 1)) {
		throw new Error('A USD invoice requires its saved PKR exchange rate');
	}

	const ar = await getAccountByCode('1200');
	const pkr = invoice.currency === 'USD' && invoice.fbr?.pkrTotals?.revenue !== undefined ? invoice.fbr.pkrTotals : null;
	const lines = [{ ledgerAccount: ar._id, partyType: 'customer', partyId: accountId, debit: amount,
		amountPKR: pkr ? round2(pkr.revenue + pkr.salesTax + pkr.fed) : undefined }];
	for (const [code, credit, key] of [['4100', revenue, 'revenue'], ['2200', salesTax, 'salesTax'], ['2210', fed, 'fed']]) {
		if (credit > 0) {
			const account = await getAccountByCode(code);
			lines.push({ ledgerAccount: account._id, credit, amountPKR: pkr?.[key] });
		}
	}

	const entry = await persistJournal({
		sourceType: 'invoice',
		sourceId: invoice._id,
		date: invoice.issuedAt || invoice.documentDate || new Date(),
		currency: invoice.currency || 'PKR',
		fxRateToPKR: invoice.exchangeRate,
		narration: `Invoice ${invoice.invoiceNumber}`,
		userId,
		lines,
	});
	await resolveFailure('invoice', invoice._id, userId, entry);
	return entry;
};

const reverseInvoiceJournal = async (invoiceId, userId) => {
	await ensureChartOfAccounts(userId);
	const invoice = await Invoice.findById(invoiceId);
	if (!invoice) throw new Error('Invoice not found');
	const existing = await findPostedJournal('invoice', invoice._id);
	if (!existing) return null;
	const reversal = await voidAndReverse(
		existing,
		userId,
		`Invoice ${invoice.invoiceNumber} cancelled`
	);
	await resolveFailure('invoice', invoice._id, userId, reversal);
	return reversal;
};

const safePostInvoiceIssued = async (invoiceId, userId) => {
	try {
		return await postInvoiceIssued(invoiceId, userId);
	} catch (error) {
		console.error('Invoice journal post failed:', error);
		await recordFailure({
			sourceType: 'invoice',
			sourceId: invoiceId,
			action: 'issue',
			error,
			userId,
		});
		return null;
	}
};

const safeReverseInvoiceJournal = async (invoiceId, userId, wasIssued) => {
	if (!wasIssued) return null;
	try {
		return await reverseInvoiceJournal(invoiceId, userId);
	} catch (error) {
		console.error('Invoice journal reverse failed:', error);
		await recordFailure({
			sourceType: 'invoice',
			sourceId: invoiceId,
			action: 'cancel',
			error,
			userId,
		});
		return null;
	}
};

const conflict = (message) => Object.assign(new Error(message), { http: 409 });

const postVendorBill = async (billId, userId) => {
	await ensureChartOfAccounts(userId);
	const purchases = await getAccountByCode('5100');
	const ap = await getAccountByCode('2100');
	const entry = await VendorBill.db.transaction(async (session) => {
		const bill = await VendorBill.findOne({ _id: billId, isActive: true }).session(session);
		if (!bill || !['draft', 'posted'].includes(bill.status)) throw conflict('Vendor bill is not postable');
		const existing = await findPostedJournal('vendor_bill', bill._id, session);
		if (existing) return existing;
		if (bill.grandTotal <= 0) throw conflict('Vendor bill total must be greater than zero');
		if (bill.currency === 'USD' && !(bill.fxRateToPKR > 1)) throw conflict('USD vendor bills require a PKR exchange rate');
		bill.status = 'posted';
		bill.postedAt ??= new Date();
		bill.postedBy ??= userId;
		await bill.save({ session });
		const journal = await writeJournal({
			sourceType: 'vendor_bill', sourceId: bill._id, date: bill.billDate, currency: bill.currency,
			fxRateToPKR: bill.fxRateToPKR, narration: `Vendor bill ${bill.billNumber}`, userId,
			lines: [
				{ ledgerAccount: purchases._id, debit: bill.grandTotal },
				{ ledgerAccount: ap._id, partyType: 'vendor', partyId: bill.vendor, credit: bill.grandTotal },
			],
		}, session);
		bill.journalEntry = journal._id;
		await bill.save({ session });
		return journal;
	});
	await resolveFailure('vendor_bill', billId, userId, entry);
	return entry;
};

const reverseVendorBill = async (billId, userId) => {
	const reversal = await VendorBill.db.transaction(async (session) => {
		const bill = await VendorBill.findOne({ _id: billId, isActive: true }).session(session);
		if (!bill) throw conflict('Vendor bill not found');
		if ((await paidByDocument('vendor_bill', [bill._id], session)).get(String(bill._id))) {
			throw conflict('Void posted payment allocations before cancelling the bill');
		}
		bill.status = 'cancelled';
		bill.purchaseOrderKey = undefined;
		await bill.save({ session });
		const existing = await findPostedJournal('vendor_bill', bill._id, session);
		return reverseJournal(existing, userId, `Vendor bill ${bill.billNumber} cancelled`, session);
	});
	await resolveFailure('vendor_bill', billId, userId, reversal);
	return reversal;
};

const postPayment = async (paymentId, userId) => {
	await ensureChartOfAccounts(userId);
	const entry = await Payment.db.transaction(async (session) => {
		const payment = await Payment.findById(paymentId).session(session);
		if (!payment || !['draft', 'posted'].includes(payment.status)) throw conflict('Payment is not postable');
		const existing = await findPostedJournal('payment', payment._id, session);
		if (existing) return existing;
		if (payment.currency === 'USD' && !(payment.fxRateToPKR > 1)) throw conflict('USD payments require a PKR exchange rate');
		await checkPaymentAllocations(payment, session);
		const inbound = payment.direction === 'inbound';
		const amount = payment.amount;
		const cash = await getAccountByCode(payment.cashAccountCode);
		const control = await getAccountByCode(inbound ? '1200' : '2100');
		payment.status = 'posted';
		payment.postedAt ??= new Date();
		payment.postedBy ??= userId;
		await payment.save({ session });
		const journal = await writeJournal({
			sourceType: 'payment', sourceId: payment._id, date: payment.date, currency: payment.currency,
			fxRateToPKR: payment.fxRateToPKR, narration: `Payment ${payment.paymentNumber}`, userId,
			lines: [
				{ ledgerAccount: cash._id, debit: inbound ? amount : 0, credit: inbound ? 0 : amount },
				{ ledgerAccount: control._id, partyType: payment.partyType, partyId: payment.partyId, debit: inbound ? 0 : amount, credit: inbound ? amount : 0 },
			],
		}, session);
		payment.journalEntry = journal._id;
		await payment.save({ session });
		return journal;
	});
	await resolveFailure('payment', paymentId, userId, entry);
	return entry;
};

const reversePayment = async (paymentId, userId) => {
	const reversal = await Payment.db.transaction(async (session) => {
		const payment = await Payment.findById(paymentId).session(session);
		if (!payment) throw conflict('Payment not found');
		if (payment.status !== 'void') {
			payment.status = 'void';
			payment.transactionKey = undefined;
			payment.voidedAt = new Date();
			payment.voidedBy = userId;
			await payment.save({ session });
		}
		const existing = await findPostedJournal('payment', payment._id, session);
		return reverseJournal(existing, userId, `Payment ${payment.paymentNumber} voided`, session);
	});
	await resolveFailure('payment', paymentId, userId, reversal);
	return reversal;
};

const retrySource = async ({ sourceType, sourceId, userId }) => {
	try {
		if (sourceType === 'invoice') {
			const invoice = await Invoice.findById(sourceId);
			if (!invoice) throw new Error('Invoice not found');
			if (invoice.status === 'Issued') {
				return postInvoiceIssued(sourceId, userId);
			}
			if (invoice.status === 'Cancelled') {
				const posted = await findPostedJournal('invoice', sourceId);
				if (!posted) {
					await JournalPostingFailure.findOneAndUpdate(
						{ sourceType: 'invoice', sourceId },
						{
							$set: {
								status: 'skipped',
								lastError: 'Cancelled invoice has no posted journal to reverse',
								lastAttemptAt: new Date(),
								resolvedAt: new Date(),
								resolvedBy: userId,
							},
						}
					);
					return null;
				}
				return reverseInvoiceJournal(sourceId, userId);
			}
			throw new Error('Invoice is not in a postable status');
		}
		if (sourceType === 'vendor_bill') {
			const bill = await VendorBill.findById(sourceId);
			if (!bill) throw new Error('Vendor bill not found');
			if (bill.status === 'posted') return postVendorBill(sourceId, userId);
			if (bill.status === 'cancelled') return reverseVendorBill(sourceId, userId);
			throw new Error('Vendor bill is still draft');
		}
		if (sourceType === 'payment') {
			const payment = await Payment.findById(sourceId);
			if (!payment) throw new Error('Payment not found');
			if (payment.status === 'posted') return postPayment(sourceId, userId);
			if (payment.status === 'void') return reversePayment(sourceId, userId);
			throw new Error('Payment is still draft');
		}
		throw new Error('Unsupported source type for retry');
	} catch (error) {
		if (error.code === DUPLICATE_KEY) {
			const existing = await findPostedJournal(sourceType, sourceId);
			if (existing) {
				await resolveFailure(sourceType, sourceId, userId, existing);
				return existing;
			}
		}
		throw error;
	}
};

module.exports = {
	writeJournal,
	invoiceTaxAmounts,
	ensureChartOfAccounts,
	findPostedJournal,
	persistJournal,
	postInvoiceIssued,
	invoiceRevenue,
	reverseInvoiceJournal,
	safePostInvoiceIssued,
	safeReverseInvoiceJournal,
	postVendorBill,
	reverseVendorBill,
	postPayment,
	reversePayment,
	retrySource,
	recordFailure,
	resolveFailure,
	rebuildPartyBalance,
	fxRate,
	round2,
};
