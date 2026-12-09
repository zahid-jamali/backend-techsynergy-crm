const Invoice = require('../models/Invoice');
const InvoiceAdjustment = require('../models/InvoiceAdjustment');
const JournalEntry = require('../models/JournalEntry');
const FbrSubmission = require('../models/FbrSubmission');
const { ensureChartOfAccounts, getAccountByCode } = require('../lib/ledger/seedChartOfAccounts');
const { invoiceRevenue, writeJournal, round2 } = require('../lib/ledger/postingService');
const fbrConfig = require('../lib/fbr/config');
const fbrClient = require('../lib/fbr/client');
const { pktDate } = require('../lib/fbr/invoiceService');
const { buildNotePayload } = require('../lib/fbr/notePayload');

const fields = ['revenue', 'salesTax', 'furtherTax', 'extraTax', 'fed'];

const validateLinkedNote = async (req, res) => {
	try {
		const environment = fbrConfig.env();
		if (!fbrConfig.isEnabled() || !fbrConfig.token()) return res.status(503).json({ msg: 'FBR is not configured for this environment' });
		const invoice = await Invoice.findOne({ _id: req.params.id, isActive: true, status: 'Issued', 'fbr.environment': environment });
		if (!invoice?.fbr?.irn) return res.status(409).json({ msg: 'An issued FBR invoice in this environment is required' });
		const filter = { invoice: invoice._id, source: 'invoice', mode: 'post', environment, request: { $exists: true } };
		let source = await FbrSubmission.findOne({ ...filter, ok: true, irn: invoice.fbr.irn }).lean();
		if (!source && invoice.fbrReconciliations?.some((review) => review.outcome === 'accepted' && review.irn === invoice.fbr.irn)) {
			source = await FbrSubmission.findOne(filter).sort({ createdAt: -1 }).lean();
		}
		if (!source?.request) return res.status(409).json({ msg: 'The original FBR request is missing. Verify the note through your integrator.' });
		let payload;
		try {
			payload = buildNotePayload({ original: source.request, originalIrn: invoice.fbr.irn,
				invoiceDate: pktDate(), reason: req.body.reason, reasonRemarks: req.body.reasonRemarks,
				lines: req.body.lines, sandbox: environment === 'sandbox' });
		} catch (error) {
			return res.status(422).json({ msg: error.message });
		}
		const errors = fbrClient.preflight(payload);
		if (errors.length) return res.status(422).json({ msg: errors[0], errors });
		const started = Date.now();
		const { result, raw } = await fbrClient.send('validate', payload);
		await FbrSubmission.create({ invoice: invoice._id, source: 'note_validation', mode: 'validate', environment,
			scenarioId: payload.scenarioId, ok: result.ok, httpStatus: result.httpStatus, responseKind: result.responseKind,
			statusCode: result.statusCode, errorCode: result.errorCode, error: result.error, itemErrors: result.itemErrors,
			request: payload, response: raw, durationMs: Date.now() - started, createdBy: req.user.id });
		const message = result.ok ? 'PRAL validated the linked note.' : result.errorCode === '0510'
			? 'PRAL returned a service exception (0510). The note has no validation confirmation.' : result.error;
		return res.status(result.ok ? 200 : fbrClient.isDefinitiveRejection(result) ? 422 : 502).json({
			success: result.ok, msg: message, code: result.errorCode, responseKind: result.responseKind,
		});
	} catch (error) {
		console.error('Validate linked PRAL note:', error);
		return res.status(500).json({ msg: 'Failed to validate the linked note' });
	}
};

const recordVerifiedAdjustment = async (req, res) => {
	const { type, irn: number, evidence: reference, documentDate } = req.body;
	const irn = typeof number === 'string' ? number.trim().toUpperCase() : '';
	const evidence = typeof reference === 'string' ? reference.trim() : '';
	const date = new Date(documentDate);
	if (!['debit', 'credit'].includes(type) || !/^[A-Z0-9-]{15,40}$/.test(irn) || !evidence || evidence.length > 1000 ||
		!/^\d{4}-\d{2}-\d{2}$/.test(documentDate || '') || !Number.isFinite(date.getTime()) ||
		date.toISOString().slice(0, 10) !== documentDate || date > new Date() ||
		fields.some((field) => !Number.isFinite(Number(req.body[field] ?? 0)) || Number(req.body[field] ?? 0) < 0)) {
		return res.status(422).json({ msg: 'Enter a verified FBR note, its date, amounts and evidence reference' });
	}
	const amounts = Object.fromEntries(fields.map((field) => [field, round2(req.body[field])]));
	const gross = round2(fields.reduce((sum, field) => sum + amounts[field], 0));
	if (gross <= 0) return res.status(422).json({ msg: 'The note must have a positive value' });
	try {
		await ensureChartOfAccounts(req.user.id);
		const accounts = await Promise.all(['1200', '4100', '2200', '2210'].map(getAccountByCode));
		const outcome = await Invoice.db.transaction(async (session) => {
			const invoice = await Invoice.findOneAndUpdate(
				{ _id: req.params.id, isActive: true, status: 'Issued' }, { $inc: { allocationVersion: 1 } },
				{ session, new: true, timestamps: false }
			).populate({ path: 'order', populate: { path: 'finalQuote', select: 'account' } });
			if (!invoice?.fbr?.irn || invoice.fbr.environment !== fbrConfig.env()) {
				return { http: 409, msg: 'An issued invoice in the current FBR environment is required' };
			}
			if (String(invoice.issuedBy) === String(req.user.id)) return { http: 403, msg: 'A different Finance reviewer must record the verified note' };
			const account = invoice.order?.finalQuote?.account;
			if (!account || (invoice.currency === 'USD' && !(invoice.exchangeRate > 1))) return { http: 409, msg: 'Original invoice account or exchange rate is missing' };
			if (!(await JournalEntry.exists({ sourceType: 'invoice', sourceId: invoice._id, status: 'posted' }).session(session))) {
				return { http: 409, msg: 'Post the original invoice to the ledger before recording an adjustment' };
			}
			if (documentDate < invoice.documentDate.toISOString().slice(0, 10) ||
				await Invoice.exists({ 'fbr.irn': irn, 'fbr.environment': invoice.fbr.environment }).session(session)) {
				return { http: 422, msg: 'Use a distinct note IRN and a date on or after the original invoice date' };
			}
			if (type === 'credit') {
				const prior = await InvoiceAdjustment.find({ invoice: invoice._id }).session(session).lean();
				const original = { revenue: invoiceRevenue(invoice), salesTax: invoice.totals?.salesTax, furtherTax: invoice.totals?.furtherTax, extraTax: invoice.totals?.extraTax, fed: invoice.totals?.fedPayable };
				if (fields.some((field) => amounts[field] > round2(prior.reduce((remaining, note) =>
					remaining + (note.type === 'credit' ? -1 : 1) * (note[field] || 0), Number(original[field] || 0))))) {
					return { http: 422, msg: 'The credit exceeds the remaining value or tax on the original invoice' };
				}
			}
			const [note] = await InvoiceAdjustment.create([{
				invoice: invoice._id, type, environment: invoice.fbr.environment, irn, originalIrn: invoice.fbr.irn, evidence,
				documentDate: date, currency: invoice.currency, exchangeRate: invoice.exchangeRate, ...amounts, grandTotal: gross, reviewedBy: req.user.id,
			}], { session });
			const credit = type === 'credit';
			const taxes = round2(amounts.salesTax + amounts.furtherTax + amounts.extraTax);
			const lines = [{ ledgerAccount: accounts[0]._id, partyType: 'customer', partyId: account, [credit ? 'credit' : 'debit']: gross }];
			for (const [index, value] of [amounts.revenue, taxes, amounts.fed].entries()) {
				if (value > 0) lines.push({ ledgerAccount: accounts[index + 1]._id, [credit ? 'debit' : 'credit']: value });
			}
			const journal = await writeJournal({ sourceType: 'invoice_adjustment', sourceId: note._id, date,
				currency: invoice.currency, fxRateToPKR: invoice.exchangeRate, narration: `Verified FBR ${type} note for ${invoice.invoiceNumber}`, userId: req.user.id, lines }, session);
			note.journal = journal._id;
			await note.save({ session });
			return { note };
		});
		if (outcome.http) return res.status(outcome.http).json({ msg: outcome.msg });
		return res.status(201).json({ msg: 'Verified FBR note linked and posted to the ledger', data: outcome.note });
	} catch (error) {
		if (error.code === 11000) return res.status(409).json({ msg: 'This FBR note is already recorded' });
		console.error('Record FBR adjustment:', error);
		return res.status(500).json({ msg: 'Failed to record the FBR adjustment' });
	}
};

module.exports = { recordVerifiedAdjustment, validateLinkedNote };
