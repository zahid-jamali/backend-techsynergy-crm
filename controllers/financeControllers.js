const Invoice = require('../models/Invoice');
const Delivery = require('../models/Delivery');
const Order = require('../models/Order');
const { paidByDocument, invoiceAdjustmentsByDocument } = require('../lib/ledger/allocations');
const InvoiceAdjustment = require('../models/InvoiceAdjustment');
const { deliveredOrderLines, remainingDeliveryQuantities, keyOf } = require('../lib/deliveredOrderLines');
const { ProductTaxProfile } = require('../models/ProductTaxProfile');
const Account = require('../models/Account');
const { isValidObjectId } = require('mongoose');
const FbrSubmission = require('../models/FbrSubmission');
const getNextSequence = require('../lib/getNextSequence');
const ExcelJS = require('exceljs');
const QRCode = require('qrcode');
const { sendPdf } = require('../lib/pdf/renderPdf');
const fbrConfig = require('../lib/fbr/config');
const fbrClient = require('../lib/fbr/client');
const { supportsReferenceRate } = require('../lib/fbr/tax');
const {
	draftFromOrder,
	recompute,
	applyPreset,
	toDoc,
	transmit,
	scenarioDoc,
} = require('../lib/fbr/invoiceService');
const { SALE_TYPES, SCENARIOS, PROVINCES } = require('../lib/fbr/scenarios');
const {
	safePostInvoiceIssued,
	safeReverseInvoiceJournal,
	invoiceRevenue,
} = require('../lib/ledger/postingService');
const { round, quoteTotals, calculateProduct } = require('../lib/quotePricing');

const readLineTax = (tax) => {
	if (!tax || typeof tax !== 'object' || Array.isArray(tax)) return null;
	const fields = ['saleType', 'transactionTypeId', 'rate', 'rateId', 'sroScheduleNo', 'sroId', 'sroItemSerialNo'];
	const values = Object.fromEntries(fields.map((field) => [
		field, typeof tax[field] === 'string' ? tax[field].trim() : '',
	]));
	const id = (value) => /^[1-9]\d*$/.test(value);
	if (!values.saleType || !supportsReferenceRate(values.rate) || !id(values.transactionTypeId) || !id(values.rateId)) return null;
	if ((values.sroScheduleNo ? !id(values.sroId) : values.sroId || values.sroItemSerialNo)) return null;
	return values;
};

const saveProductTaxProfile = async (req, res) => {
	const { productName, description, hsCode, uoM, tax } = req.body || {};
	const settings = readLineTax(tax);
	if (typeof productName !== 'string' || !productName.trim() || productName.length > 500 ||
		(description != null && (typeof description !== 'string' || description.length > 1000)) ||
		typeof hsCode !== 'string' || !/^\d{4}\.\d{4}$/.test(hsCode.trim()) ||
		typeof uoM !== 'string' || !uoM.trim() || !settings) {
		return res.status(400).json({ msg: 'Enter a product name, valid HS code and unit, and select its FBR tax settings.' });
	}
	try {
		await ProductTaxProfile.updateOne(
			{ _id: keyOf({ productName, description }) },
			{ $set: { hsCode: hsCode.trim(), uoM: uoM.trim(), tax: settings } },
			{ upsert: true, runValidators: true }
		);
		return res.json({ success: true });
	} catch (error) {
		console.error('Save product tax profile failed:', error.message);
		return res.status(500).json({ msg: 'Unable to save product tax settings.' });
	}
};

const populateInvoice = (query) =>
	query
		.populate({
			path: 'order',
			select: 'orderNumber currency grandTotal subtotal confirmedDate finalQuote purchaseOrder',
			populate: {
				path: 'finalQuote',
				select: 'subject currency',
				populate: [
					{ path: 'deal', select: 'dealName' },
					{ path: 'account', select: 'accountName' },
					{ path: 'contact', select: 'firstName lastName email phone' },
				],
			},
		})
		.populate({
			path: 'delivery',
			select: 'deliveryNumber status deliveryNote supportingDocuments forwardedAt deliveredAt',
		})
		.populate('createdBy', 'name email')
		.populate('issuedBy', 'name email')
		.populate('replacesInvoice', 'invoiceNumber')
		.populate('fbr.submittedBy', 'name email');

const getPeriodRange = (period = 'monthly', base = new Date()) => {
	const end = new Date(base);
	end.setHours(23, 59, 59, 999);
	const start = new Date(base);

	if (period === 'weekly') {
		const day = start.getDay();
		const diff = day === 0 ? 6 : day - 1;
		start.setDate(start.getDate() - diff);
		start.setHours(0, 0, 0, 0);
	} else if (period === 'quarterly') {
		const quarter = Math.floor(start.getMonth() / 3);
		start.setMonth(quarter * 3, 1);
		start.setHours(0, 0, 0, 0);
	} else if (period === 'yearly') {
		start.setMonth(0, 1);
		start.setHours(0, 0, 0, 0);
	} else {
		start.setDate(1);
		start.setHours(0, 0, 0, 0);
	}

	return { start, end };
};

const PERIODS = ['weekly', 'monthly', 'quarterly', 'yearly'];
const pickPeriod = (p) => (PERIODS.includes(p) ? p : 'monthly');

const addDays = (d, n) => {
	const x = new Date(d);
	x.setDate(x.getDate() + n);
	return x;
};

const termsToDays = (terms = '') => {
	const m = String(terms).match(/(\d+)/);
	return m ? Number(m[1]) : 0;
};

/* ------------------------------------------------------------------ */
/* Invoices                                                            */
/* ------------------------------------------------------------------ */

const createInvoiceFromDelivery = async (req, res) => {
	try {
		const { deliveryId, cancelledInvoiceId, customerRefNo, description, termsAndConditions } = req.body;
		if (!isValidObjectId(cancelledInvoiceId || deliveryId)) {
			return res.status(400).json({ msg: 'A valid delivery or cancelled invoice is required' });
		}

		const result = await Invoice.db.transaction(async (session) => {
			let targetDelivery = deliveryId;
			let cancelled;
			if (cancelledInvoiceId) {
				cancelled = await Invoice.findOne({ _id: cancelledInvoiceId, isActive: true, status: 'Cancelled' }).session(session);
				if (!cancelled) return { http: 404, msg: 'Cancelled invoice not found' };
				if (cancelled.issuanceStartedAt || (cancelled.fbr?.irn && cancelled.fbr.environment !== 'sandbox')) {
					return { http: 409, msg: 'Reconcile the FBR submission or use the linked adjustment workflow' };
				}
				targetDelivery = cancelled.delivery;
				if (!targetDelivery) {
					const candidates = await Delivery.find({ order: cancelled.order, isActive: true, status: 'forwarded_to_finance' })
						.select('_id').limit(2).session(session);
					if (candidates.length !== 1) return { http: 409, msg: 'Open the Finance queue and select the specific delivery to invoice' };
					targetDelivery = candidates[0]._id;
				}
			}
			const delivery = await Delivery.findOneAndUpdate(
				{ _id: targetDelivery, ...(cancelled ? { order: cancelled.order } : {}), isActive: true, status: 'forwarded_to_finance' },
				{ $inc: { financeVersion: 1 } },
				{ session, new: true }
			).populate({
				path: 'order',
				populate: { path: 'finalQuote', populate: [{ path: 'account' }, { path: 'contact' }] },
			});
			if (!delivery) return { http: 409, msg: 'Invoice requires an active delivery forwarded to Finance' };
			const order = delivery.order;
			if (!order?.isActive || order.status !== 'Accepted' || !order.isSOApproved) {
				return { http: 409, msg: 'The delivery must belong to an approved sales order' };
			}
			const onDelivery = { order: order._id, isActive: true, $or: [{ delivery: delivery._id }, { delivery: null }] };
			const existing = await Invoice.findOne({ ...onDelivery, status: { $ne: 'Cancelled' } }).session(session);
			if (existing) return cancelled
				? { http: 200, id: existing._id }
				: { http: 409, msg: 'An invoice already exists for this delivery', data: existing };
			const cancelledInvoices = await Invoice.find({ ...onDelivery, status: 'Cancelled' })
				.select('delivery fbr.irn fbr.environment issuanceStartedAt').sort({ cancelledAt: -1, createdAt: -1 }).session(session);
			if (cancelledInvoices.some((inv) => inv.issuanceStartedAt || (inv.fbr?.irn && inv.fbr.environment !== 'sandbox'))) {
				return { http: 409, msg: 'This delivery has a cancelled invoice that requires FBR reconciliation or an adjustment' };
			}

			let products;
			try {
				products = deliveredOrderLines(order, delivery);
			} catch (error) {
				return { http: 422, msg: error.message };
			}
			const seq = await getNextSequence('invoice', session);
			const documentDate = new Date();
			const profiles = await ProductTaxProfile.find({ _id: { $in: products.map(keyOf) } }).session(session).lean();
			const productProfiles = new Map(profiles.map(({ _id, hsCode, uoM, tax }) => [_id, { hsCode, uoM, tax }]));
			const draft = draftFromOrder({ ...order.toObject(), products }, productProfiles);
			const invoice = new Invoice({
				invoiceNumber: `INV-${documentDate.getFullYear()}-${String(seq).padStart(5, '0')}`,
				order: order._id,
				delivery: delivery._id,
				replacesInvoice: cancelled?._id || cancelledInvoices.find((inv) => inv.delivery)?._id,
				documentDate,
				paymentTerms: 'Net 30',
				dueDate: addDays(documentDate, 30),
				customerRefNo: customerRefNo || '',
				description: description || `Supply against sell order ${order.orderNumber || ''}`.trim(),
				currency: order.currency || 'PKR',
				termsAndConditions: termsAndConditions || order.invoiceTermsAndConditions || [],
				...draft,
				status: 'Draft',
				createdBy: req.user.id,
			});
			recompute(invoice);
			await invoice.save({ session });
			return { http: 201, id: invoice._id };
		});

		if (!result.id) return res.status(result.http).json({ msg: result.msg, data: result.data });
		const data = await populateInvoice(Invoice.findById(result.id));
		return res.status(result.http).json({ success: true, msg: result.http === 201 ? 'Draft invoice created from delivered quantities' : 'Invoice already exists', data });
	} catch (error) {
		console.error('Create Invoice Error:', error);
		return res.status(500).json({ msg: 'Failed to create invoice' });
	}
};

const getInvoices = async (req, res) => {
	try {
		const { status, fbrStatus, q } = req.query;
		const filter = { isActive: true };
		if (status) filter.status = status;
		if (fbrStatus) filter['fbr.status'] = fbrStatus;
		if (q) {
			const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
			filter.$or = [
				{ invoiceNumber: rx },
				{ 'buyer.businessName': rx },
				{ 'buyer.ntnCnic': rx },
				{ 'fbr.irn': rx },
				{ customerRefNo: rx },
			];
		}

		const invoices = await populateInvoice(Invoice.find(filter).sort({ createdAt: -1 }).limit(500)).lean();
		const ids = invoices.filter((invoice) => invoice.status === 'Issued').map((invoice) => invoice._id);
		const [paid, adjusted] = await Promise.all([paidByDocument('invoice', ids), invoiceAdjustmentsByDocument(ids)]);
		return res.json({ success: true, data: invoices.map((invoice) => ({ ...invoice,
			balanceDue: invoice.status === 'Issued' ? Math.max(0, round(invoice.grandTotal + (adjusted.get(String(invoice._id)) || 0) - (paid.get(String(invoice._id)) || 0))) : null,
		})) });
	} catch (error) {
		console.error('Get Invoices Error:', error);
		return res.status(500).json({ msg: 'Failed to fetch invoices' });
	}
};

const getInvoiceById = async (req, res) => {
	try {
		const invoice = await populateInvoice(Invoice.findById(req.params.id));
		if (!invoice || !invoice.isActive) {
			return res.status(404).json({ msg: 'Invoice not found' });
		}
		const submissions = await FbrSubmission.find({ invoice: invoice._id })
			.select('-request -response')
			.sort({ createdAt: -1 })
			.limit(20)
			.populate('createdBy', 'name');
		const [paid, notes] = await Promise.all([
			paidByDocument('invoice', [invoice._id]),
			InvoiceAdjustment.find({ invoice: invoice._id }).sort({ documentDate: -1 }).lean(),
		]);
		const adjusted = notes.reduce((total, note) => total + noteSign(note) * note.grandTotal, 0);
		return res.json({ success: true, data: { ...invoice.toObject(),
			balanceDue: invoice.status === 'Issued' ? Math.max(0, round(invoice.grandTotal + adjusted - (paid.get(invoice.id) || 0))) : null,
		}, submissions, adjustments: notes });
	} catch (error) {
		console.error('Get Invoice Error:', error);
		return res.status(500).json({ msg: 'Failed to fetch invoice' });
	}
};

const EDITABLE_LINE_FIELDS = [
	'productName',
	'description',
	'hsCode',
	'uoM',
	'quantity',
	'unitPrice',
	'discount',
	'fixedNotifiedValue',
	'extraTax',
	'fedPayable',
	'salesTaxWithheldAtSource',
];

const updateInvoice = async (req, res) => {
	try {
		const invoice = await Invoice.findById(req.params.id);
		if (!invoice || !invoice.isActive) {
			return res.status(404).json({ msg: 'Invoice not found' });
		}
		if (invoice.status !== 'Draft' || invoice.issuanceStartedAt) {
			return res.status(400).json({ msg: 'Only draft invoices can be edited' });
		}

		const body = req.body || {};
		if (body.orderVarianceReason !== undefined) {
			if (typeof body.orderVarianceReason !== 'string' || body.orderVarianceReason.length > 1000) {
				return res.status(400).json({ msg: 'Order variance reason must be at most 1000 characters' });
			}
			invoice.orderVarianceReason = body.orderVarianceReason.trim();
		}

		['customerRefNo', 'description', 'notes', 'paymentTerms'].forEach((k) => {
			if (body[k] !== undefined) invoice[k] = body[k];
		});
		if (body.documentDate) invoice.documentDate = new Date(body.documentDate);
		if (body.dueDate) invoice.dueDate = new Date(body.dueDate);
		else if (body.paymentTerms !== undefined) {
			invoice.dueDate = addDays(invoice.documentDate, termsToDays(invoice.paymentTerms));
		}
		if (body.exchangeRate !== undefined) invoice.exchangeRate = Number(body.exchangeRate) || 1;
		if (Array.isArray(body.termsAndConditions)) {
			invoice.termsAndConditions = body.termsAndConditions.map((t) => String(t).trim()).filter(Boolean);
		}

		if (body.buyer) {
			const b = body.buyer;
			const cur = invoice.buyer?.toObject ? invoice.buyer.toObject() : invoice.buyer || {};
			invoice.buyer = {
				...cur,
				...['businessName', 'ntnCnic', 'strn', 'registrationType', 'province', 'address', 'contactName', 'phone', 'email']
					.filter((k) => b[k] !== undefined)
					.reduce((o, k) => ({ ...o, [k]: typeof b[k] === 'string' ? b[k].trim() : b[k] }), {}),
			};
		}

		if (body.tax) {
			const t = body.tax;
			const cur = invoice.tax?.toObject ? invoice.tax.toObject() : invoice.tax || {};
			const switching = t.saleTypeKey && t.saleTypeKey !== cur.saleTypeKey;
			const base = switching
				? applyPreset({}, t.saleTypeKey)
				: applyPreset(cur, cur.saleTypeKey);
			invoice.tax = {
				...base,
				...(t.rate !== undefined && !switching ? { rate: t.rate } : {}),
				...(t.sroScheduleNo !== undefined && !switching ? { sroScheduleNo: t.sroScheduleNo } : {}),
				...(t.sroItemSerialNo !== undefined && !switching ? { sroItemSerialNo: t.sroItemSerialNo } : {}),
				furtherTaxPercent:
					t.furtherTaxPercent !== undefined ? Number(t.furtherTaxPercent) || 0 : cur.furtherTaxPercent || 0,
				retailToEndConsumer:
					t.retailToEndConsumer !== undefined ? Boolean(t.retailToEndConsumer) : Boolean(cur.retailToEndConsumer),
			};
		}

		if (Array.isArray(body.lines)) {
			if (!body.lines.length) {
				return res.status(400).json({ msg: 'An invoice needs at least one line item' });
			}
			const invalidTax = body.lines.findIndex((line) => !line || (line.tax != null && !readLineTax(line.tax)));
			if (invalidTax !== -1) {
				return res.status(400).json({ msg: `Line ${invalidTax + 1}: choose complete FBR tax settings or use invoice defaults.` });
			}
			invoice.lines = body.lines.map((l) =>
				EDITABLE_LINE_FIELDS.reduce((o, k) => {
					if (l[k] === undefined) return o;
					o[k] = ['productName', 'description', 'hsCode', 'uoM'].includes(k)
						? String(l[k]).trim()
						: Math.max(0, Number(l[k]) || 0);
					return o;
				}, l.tax ? { tax: readLineTax(l.tax) } : {})
			);
			if (invoice.lines.some((l) => !l.productName)) {
				return res.status(400).json({ msg: 'Every line needs a product name' });
			}
		}

		recompute(invoice);
		if (invoice.fbr?.status === 'validated') invoice.fbr.status = 'not_submitted';
		await invoice.save();

		// Remember buyer tax identity on the account for the next invoice.
		if (body.buyer || body.tax) {
			const order = await Order.findById(invoice.order).populate('finalQuote', 'account');
			const accountId = order?.finalQuote?.account;
			if (accountId) {
				await Account.updateOne(
					{ _id: accountId },
					{
						$set: {
							'meta.fbrBuyer': {
								ntnCnic: invoice.buyer.ntnCnic,
								strn: invoice.buyer.strn,
								registrationType: invoice.buyer.registrationType,
								province: invoice.buyer.province,
								address: invoice.buyer.address,
								saleTypeKey: invoice.tax.saleTypeKey,
							},
						},
					}
				).catch((e) => console.error('Remember buyer failed:', e.message));
			}
		}

		const populated = await populateInvoice(Invoice.findById(invoice._id));
		return res.json({ success: true, msg: 'Invoice saved', data: populated });
	} catch (error) {
		console.error('Update Invoice Error:', error);
		return res.status(500).json({ msg: 'Failed to update invoice' });
	}
};

const fbrErrorResponse = (res, out, fallback) =>
	res.status(['connection_error', 'transport_error'].includes(out.result?.responseKind) ? 502 : 422).json({
		msg: out.errors?.length ? out.errors[0] : out.result?.error || fallback,
		errors: out.errors || [],
		fbr: out.result,
	});

const validateInvoiceWithFbr = async (req, res) => {
	try {
		const invoice = await Invoice.findById(req.params.id);
		if (!invoice || !invoice.isActive) return res.status(404).json({ msg: 'Invoice not found' });
		if (!fbrConfig.isEnabled()) return res.status(400).json({ msg: 'FBR digital invoicing is disabled' });
		if (invoice.status !== 'Draft' || invoice.issuanceStartedAt) return res.status(409).json({ msg: 'Only unlocked drafts are validated' });

		const out = await transmit({
			mode: 'validate',
			doc: toDoc(invoice),
			invoiceId: invoice._id,
			userId: req.user.id,
		});

		invoice.fbr = {
			...(invoice.fbr?.toObject ? invoice.fbr.toObject() : invoice.fbr),
			environment: fbrConfig.env(),
			scenarioId: out.payload.scenarioId,
			lastValidatedAt: new Date(),
			status: out.result.ok ? 'validated' : 'failed',
			lastErrorCode: out.result.ok ? '' : out.result.errorCode || '',
			lastError: out.result.ok ? '' : out.errors?.join('; ') || out.result.error,
		};
		await invoice.save();

		if (!out.result.ok) return fbrErrorResponse(res, out, 'FBR validation failed');
		return res.json({ success: true, msg: 'FBR validation passed â€” ready to issue', fbr: out.result });
	} catch (error) {
		console.error('FBR Validate Error:', error);
		return res.status(500).json({ msg: 'Failed to validate invoice with FBR' });
	}
};

const updateOrderInvoicing = async (orderId, session = null) => {
	const order = await Order.findById(orderId).session(session);
	if (!order) return;
	const deliveries = await Delivery.find({ order: orderId, isActive: true, status: { $in: ['delivered', 'forwarded_to_finance'] } }).session(session);
	const shipped = deliveries.length > 0 && !remainingDeliveryQuantities(order, deliveries).some((quantity) => quantity > 0);
	if (!shipped) return;
	const billed = await Invoice.distinct('delivery', { order: orderId, isActive: true, status: 'Issued' }).session(session);
	if (deliveries.every((delivery) => billed.some((id) => String(id) === String(delivery._id)))) {
		await Order.updateOne({ _id: orderId }, { $set: { fulfillmentStatus: 'invoiced' } }, { session });
	}
};

const issueInvoice = async (req, res) => {
	try {
		if (process.env.NODE_ENV === 'production' && (!fbrConfig.isEnabled() || fbrConfig.env() !== 'production')) {
			return res.status(503).json({ msg: 'Production invoice issuance requires production FBR reporting' });
		}
		const invoice = await Invoice.findById(req.params.id);
		if (!invoice || !invoice.isActive) {
			return res.status(404).json({ msg: 'Invoice not found' });
		}
		if (invoice.status === 'Issued') {
			return res.status(400).json({ msg: 'Invoice already issued' });
		}
		if (invoice.status === 'Cancelled') {
			return res.status(400).json({ msg: 'Cancelled invoices cannot be issued' });
		}
		if (invoice.issuanceStartedAt) {
			return res.status(409).json({ msg: 'Issuance already started. Reconcile the FBR submission before retrying.' });
		}
		if (!invoice.lines?.length || !(invoice.grandTotal > 0)) {
			return res.status(400).json({ msg: 'Add line items before issuing the invoice' });
		}

		recompute(invoice);
		const order = await Order.findById(invoice.order).select('isActive status isSOApproved grandTotal currency products otherTax');
		const delivery = await Delivery.findOne({ _id: invoice.delivery, order: invoice.order, isActive: true, status: 'forwarded_to_finance' });
		if (!delivery || !order?.isActive || order.status !== 'Accepted' || !order.isSOApproved) {
			return res.status(409).json({ msg: 'Issuance requires an approved order and a delivery forwarded to Finance' });
		}
		const duplicates = await Invoice.exists({
			_id: { $ne: invoice._id }, delivery: delivery._id, isActive: true, status: { $ne: 'Cancelled' },
		});
		if (duplicates) return res.status(409).json({ msg: 'Resolve multiple active invoices for this delivery before issuing' });

		let delivered;
		try {
			delivered = deliveredOrderLines(order, delivery);
		} catch (error) {
			return res.status(422).json({ msg: error.message });
		}
		const lineTerms = (lines) => lines.map(({ productName, quantity }) =>
			JSON.stringify([productName, quantity])
		).sort();
		if (JSON.stringify(lineTerms(delivered)) !== JSON.stringify(lineTerms(invoice.lines))) {
			return res.status(422).json({ msg: 'Invoice products and quantities must match the signed delivery' });
		}
		const expected = quoteTotals(delivered.map(({ quantity, listPrice, Tax }) =>
			calculateProduct({ quantity, listPrice, Tax })
		), order.otherTax);
		const prices = (lines, getPrice) => lines.map((line) =>
			JSON.stringify([line.productName, line.quantity, round(getPrice(line))])
		).sort();
		const deliveredNet = round(delivered.reduce((total, line) => total + line.quantity * line.listPrice, 0));
		const hasVariance = expected.grandTotal !== invoice.grandTotal || deliveredNet !== invoice.subtotal ||
			order.currency !== invoice.currency || JSON.stringify(prices(delivered, (line) => line.listPrice)) !==
				JSON.stringify(prices(invoice.lines, (line) => line.unitPrice));
		if (hasVariance && !invoice.orderVarianceReason) {
			return res.status(422).json({ msg: 'Record why the invoice prices or taxes differ from the approved delivery before issuing' });
		}

		if (invoice.currency === 'USD' && !(invoice.exchangeRate > 1)) {
			return res.status(400).json({ msg: 'Enter the PKR exchange rate before issuing a USD invoice' });
		}
		if (fbrConfig.isEnabled()) {
			invoice.issuanceStartedAt = new Date();
			invoice.issuanceEnvironment = fbrConfig.env();
			await invoice.save();
			const out = await transmit({
				mode: 'post',
				doc: toDoc(invoice),
				invoiceId: invoice._id,
				userId: req.user.id,
			});
			const prev = invoice.fbr?.toObject ? invoice.fbr.toObject() : invoice.fbr || {};
			if (!out.result.ok || !out.result.irn) {
				const canRetry = out.errors?.length || fbrClient.isDefinitiveRejection(out.result) ||
					out.result.responseKind === 'connection_error';
				if (canRetry) {
					invoice.issuanceStartedAt = undefined;
					invoice.issuanceEnvironment = undefined;
				}
				invoice.fbr = {
					...prev,
					environment: fbrConfig.env(),
					scenarioId: out.payload.scenarioId,
					status: 'failed',
					attempts: (prev.attempts || 0) + 1,
					lastErrorCode: out.result.errorCode || '',
					lastError: out.errors?.join('; ') || out.result.error ||
						'FBR returned no invoice reference number. Check this submission in IRIS before retrying.',
				};
				await invoice.save();
				return fbrErrorResponse(res, out, invoice.fbr.lastError);
			}
			const itemNos = out.result.itemNumbers || [];
			invoice.lines = invoice.lines.map((l, i) => ({
				...(l.toObject ? l.toObject() : l),
				fbrItemInvoiceNo: itemNos[i]?.invoiceNo || '',
			}));
			invoice.fbr = {
				...prev,
				environment: fbrConfig.env(),
				scenarioId: out.payload.scenarioId,
				status: 'submitted',
				irn: out.result.irn,
				dated: out.result.dated,
				submittedAt: new Date(),
				submittedBy: req.user.id,
				attempts: (prev.attempts || 0) + 1,
				lastErrorCode: '',
				lastError: '',
				pkrTotals: fbrClient.payloadLedgerTotals(out.payload),
			};
		}

		invoice.status = 'Issued';
		invoice.issuanceStartedAt = undefined;
		invoice.issuanceEnvironment = undefined;
		invoice.issuedAt = new Date();
		invoice.issuedBy = req.user.id;
		await invoice.save();

		const journal = await safePostInvoiceIssued(invoice._id, req.user.id);
		await updateOrderInvoicing(invoice.order);
		const populated = await populateInvoice(Invoice.findById(invoice._id));
		const message = invoice.fbr?.irn
			? `Invoice issued and reported to FBR (IRN ${invoice.fbr.irn})`
			: 'Invoice issued';
		return res.json({
			success: true,
			msg: journal ? message : `${message}. Ledger posting is pending. Review Posting Repair.`,
			ledgerPosting: journal ? 'posted' : 'pending',
			data: populated,
		});
	} catch (error) {
		if (error.name === 'VersionError') {
			return res.status(409).json({ msg: 'Invoice changed during issuance. Refresh and check its status.' });
		}
		console.error('Issue Invoice Error:', error);
		return res.status(500).json({ msg: 'Failed to issue invoice' });
	}
};

const reconcileFbrInvoice = async (req, res) => {
	try {
		const { outcome } = req.body;
		const evidence = typeof req.body.evidence === 'string' ? req.body.evidence.trim() : '';
		if (!['accepted', 'not_posted'].includes(outcome) || !evidence || evidence.length > 1000) {
			return res.status(400).json({ msg: 'Enter the outcome and the IRIS or integrator reconciliation reference' });
		}
		const result = await Invoice.db.transaction(async (session) => {
			const invoice = await Invoice.findOne({ _id: req.params.id, isActive: true, status: 'Draft' }).session(session);
			if (!invoice?.issuanceStartedAt) return { http: 409, msg: 'No locked FBR attempt to reconcile' };
			const attempt = await FbrSubmission.findOne({
				invoice: invoice._id, source: 'invoice', mode: 'post', createdAt: { $gte: invoice.issuanceStartedAt },
			}).sort({ createdAt: -1 }).session(session);
			if (attempt?.httpStatus == null &&
				Date.now() - invoice.issuanceStartedAt.getTime() < fbrConfig.timeoutMs() + 10000) {
				return { http: 409, msg: 'The FBR submission may still be running. Wait for it to finish before reconciling.' };
			}
			const environment = invoice.issuanceEnvironment || attempt?.environment;
			if (!environment || environment !== fbrConfig.env()) return { http: 409, msg: 'Reconcile this attempt in its original FBR environment' };
			if (attempt?.createdBy && String(attempt.createdBy) === String(req.user.id)) {
				return { http: 403, msg: 'A different reviewer must reconcile this submission' };
			}
			const acceptedIrn = attempt?.irn;
			const irn = typeof req.body.irn === 'string' ? req.body.irn.trim() : '';
			if (outcome === 'not_posted' && (acceptedIrn || attempt?.response?.validationResponse?.invoiceStatuses?.some((item) => item.invoiceNo))) {
				return { http: 409, msg: 'The response contains an FBR invoice number. Reconcile the accepted or partially accepted submission.' };
			}
			if (outcome === 'accepted') {
				if (!attempt?.request || (attempt.irn && !attempt.ok)) {
					return { http: 409, msg: 'A complete submitted payload and a reconciled FBR outcome are required' };
				}
				if (!/^[A-Z0-9-]{15,40}$/i.test(irn) || (acceptedIrn && acceptedIrn !== irn)) {
					return { http: 422, msg: 'Enter the matching IRN verified against the submitted invoice in IRIS' };
				}
				const duplicate = await Invoice.exists({ _id: { $ne: invoice._id }, 'fbr.irn': irn, 'fbr.environment': environment }).session(session);
				if (duplicate) return { http: 409, msg: 'That IRN belongs to another CRM invoice' };
				invoice.fbr.status = 'submitted';
				invoice.fbr.irn = irn;
				invoice.fbr.environment = environment;
				invoice.fbr.scenarioId = attempt?.scenarioId || invoice.fbr.scenarioId;
				invoice.fbr.dated = attempt?.dated;
				invoice.fbr.pkrTotals = fbrClient.payloadLedgerTotals(attempt.request);
				invoice.fbr.submittedAt = invoice.issuanceStartedAt;
				invoice.fbr.submittedBy = attempt?.createdBy;
				invoice.status = 'Issued';
				invoice.issuedAt = invoice.issuanceStartedAt;
				invoice.issuedBy = attempt?.createdBy || req.user.id;
			} else {
				invoice.fbr.status = 'not_submitted';
			}
			invoice.fbr.lastError = '';
			invoice.fbr.lastErrorCode = '';
			invoice.fbrReconciliations.push({ outcome, irn: outcome === 'accepted' ? irn : undefined, evidence, reviewer: req.user.id, date: new Date() });
			invoice.issuanceStartedAt = undefined;
			invoice.issuanceEnvironment = undefined;
			await invoice.save({ session });
			if (outcome === 'accepted') await updateOrderInvoicing(invoice.order, session);
			return { id: invoice._id };
		});
		if (result.http) return res.status(result.http).json({ msg: result.msg });
		const journal = outcome === 'accepted' ? await safePostInvoiceIssued(result.id, req.user.id) : null;
		return res.json({ success: true, msg: outcome === 'accepted' ? 'FBR invoice reconciled' : 'Draft reopened after FBR reconciliation', ledgerPosting: journal ? 'posted' : outcome === 'accepted' ? 'pending' : undefined });
	} catch (error) {
		console.error('Reconcile FBR Invoice Error:', error);
		return res.status(500).json({ msg: 'Failed to reconcile FBR invoice' });
	}
};

const cancelInvoice = async (req, res) => {
	try {
		const reason = String(req.body?.reason || '').trim();
		const result = await Invoice.db.transaction(async (session) => {
			const invoice = await Invoice.findOne({ _id: req.params.id, isActive: true }).session(session);
			if (!invoice) return { http: 404, msg: 'Invoice not found' };
			if (invoice.status === 'Cancelled') return { http: 409, msg: 'Invoice is already cancelled' };
			if (invoice.issuanceStartedAt) return { http: 409, msg: 'Reconcile the pending FBR submission before cancelling' };
			if (invoice.fbr?.irn && invoice.fbr.environment !== 'sandbox') {
				return { http: 409, msg: 'Use a linked FBR adjustment for an issued tax invoice' };
			}
			const wasIssued = invoice.status === 'Issued';
			if (wasIssued && !reason) return { http: 400, msg: 'A cancellation reason is required for issued invoices' };
			if ((await paidByDocument('invoice', [invoice._id], session)).get(invoice.id)) {
				return { http: 409, msg: 'Void posted payment allocations before cancelling the invoice' };
			}
			if (await InvoiceAdjustment.exists({ invoice: invoice._id }).session(session)) {
				return { http: 409, msg: 'The invoice has verified FBR notes and cannot be cancelled' };
			}
			invoice.status = 'Cancelled';
			invoice.cancelledAt = new Date();
			invoice.cancelledBy = req.user.id;
			invoice.cancelReason = reason;
			await invoice.save({ session });
			if (wasIssued) await Order.updateOne({ _id: invoice.order, fulfillmentStatus: 'invoiced' }, { $set: { fulfillmentStatus: 'forwarded_to_finance' } }, { session });
			return { invoice, wasIssued };
		});
		if (result.http) return res.status(result.http).json({ msg: result.msg });
		await safeReverseInvoiceJournal(result.invoice._id, req.user.id, result.wasIssued);
		return res.json({ success: true, msg: 'Invoice cancelled', data: result.invoice });
	} catch (error) {
		console.error('Cancel Invoice Error:', error);
		return res.status(500).json({ msg: 'Failed to cancel invoice' });
	}
};

const downloadInvoicePdf = async (req, res) => {
	try {
		const invoice = await Invoice.findById(req.params.id)
			.populate({
				path: 'order',
				select: 'orderNumber confirmedDate finalQuote',
				populate: { path: 'finalQuote', select: 'subject' },
			})
			.populate('delivery', 'deliveryNumber deliveredAt')
			.populate('issuedBy', 'name')
			.lean();
		if (!invoice || !invoice.isActive) {
			return res.status(404).json({ msg: 'Invoice not found' });
		}
		let qrDataUrl = null;
		if (invoice.fbr?.irn) {
			// FBR spec: QR version 2.0 (25x25), printed at 1.0 x 1.0 inch.
			const opts = { errorCorrectionLevel: 'L', margin: 0, width: 300 };
			qrDataUrl = await QRCode.toDataURL(invoice.fbr.irn, { ...opts, version: 2 }).catch(() =>
				QRCode.toDataURL(invoice.fbr.irn, opts)
			);
		}
		return sendPdf(
			res,
			'TaxInvoiceDocument',
			{ invoice, seller: fbrConfig.seller(), qrDataUrl },
			`${invoice.invoiceNumber}.pdf`
		);
	} catch (error) {
		console.error('Invoice PDF Error:', error);
		if (!res.headersSent) return res.status(500).json({ msg: 'Failed to generate invoice PDF' });
	}
};

/* ------------------------------------------------------------------ */
/* Queue, dashboard, reports                                           */
/* ------------------------------------------------------------------ */

const getFinanceQueue = async (req, res) => {
	try {
		const deliveries = await Delivery.find({
			isActive: true,
			status: 'forwarded_to_finance',
		})
			.sort({ forwardedAt: -1 })
			.populate({
				path: 'order',
				select: 'orderNumber grandTotal currency finalQuote',
				populate: {
					path: 'finalQuote',
					select: 'subject currency',
					populate: [
						{ path: 'deal', select: 'dealName' },
						{ path: 'account', select: 'accountName' },
					],
				},
			})
			.populate('forwardedBy', 'name');

		const deliveryIds = deliveries.map((d) => d._id);
		const invoices = await Invoice.find({
			delivery: { $in: deliveryIds },
			isActive: true,
			status: { $ne: 'Cancelled' },
		}).select('delivery status invoiceNumber fbr.status fbr.irn grandTotal');

		const invoiceByDelivery = {};
		invoices.forEach((inv) => {
			invoiceByDelivery[String(inv.delivery)] = inv;
		});

		const data = deliveries.map((d) => ({
			...d.toObject(),
			invoice: invoiceByDelivery[String(d._id)] || null,
		}));

		return res.json({ success: true, data });
	} catch (error) {
		console.error('Finance Queue Error:', error);
		return res.status(500).json({ msg: 'Failed to load finance queue' });
	}
};

const getFinanceDashboard = async (req, res) => {
	try {
		const { start, end } = getPeriodRange('monthly');
		const sixMonthsAgo = new Date(start);
		sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
		const pkrRate = { $cond: [{ $eq: ['$currency', 'USD'] }, { $ifNull: ['$exchangeRate', 1] }, 1] };
		const billedTax = ['salesTax', 'furtherTax', 'extraTax', 'fedPayable'].map((key) =>
			({ $ifNull: [`$totals.${key}`, 0] })
		);

		const [
			queueAll,
			draftCount,
			issuedCount,
			cancelledCount,
			fbrFailed,
			fbrSubmitted,
			issuedThisMonth,
			recentInvoices,
			trend,
			pastDue,
		] = await Promise.all([
			Delivery.find({ isActive: true, status: 'forwarded_to_finance' }).select('_id'),
			Invoice.countDocuments({ isActive: true, status: 'Draft' }),
			Invoice.countDocuments({ isActive: true, status: 'Issued' }),
			Invoice.countDocuments({ isActive: true, status: 'Cancelled' }),
			Invoice.countDocuments({ isActive: true, status: 'Draft', 'fbr.status': 'failed' }),
			Invoice.countDocuments({ isActive: true, 'fbr.status': 'submitted' }),
			Invoice.find({
				isActive: true,
				status: 'Issued',
				issuedAt: { $gte: start, $lte: end },
			}).select('grandTotal totals currency exchangeRate'),
			populateInvoice(Invoice.find({ isActive: true }).sort({ updatedAt: -1 }).limit(8)),
			Invoice.aggregate([
				{ $match: { isActive: true, status: 'Issued', issuedAt: { $gte: sixMonthsAgo } } },
				{
					$group: {
						_id: { y: { $year: '$issuedAt' }, m: { $month: '$issuedAt' } },
						revenue: { $sum: { $multiply: [{ $subtract: [{ $ifNull: ['$grandTotal', 0] }, { $add: billedTax }] }, pkrRate] } },
						salesTax: { $sum: { $multiply: [{ $ifNull: ['$totals.salesTax', 0] }, pkrRate] } },
						count: { $sum: 1 },
					},
				},
				{ $sort: { '_id.y': 1, '_id.m': 1 } },
			]),
			Invoice.find({ isActive: true, status: 'Issued', dueDate: { $lt: new Date() } }).select('grandTotal').lean(),
		]);

		const invoiced = await Invoice.find({
			delivery: { $in: queueAll.map((d) => d._id) },
			isActive: true,
			status: { $ne: 'Cancelled' },
		}).select('_id');

		const pastDueIds = pastDue.map((invoice) => invoice._id);
		const [paid, adjusted, notes] = await Promise.all([
			paidByDocument('invoice', pastDueIds), invoiceAdjustmentsByDocument(pastDueIds),
			InvoiceAdjustment.find({ documentDate: { $gte: sixMonthsAgo, $lte: end } }).lean(),
		]);
		const monthlyNotes = notes.filter((note) => note.documentDate >= start);
		const monthlyRevenue = issuedThisMonth.reduce((s, inv) => s + toPkr(inv, invoiceRevenue(inv)), 0) + sumNotes(monthlyNotes, 'revenue');
		const monthlySalesTax = issuedThisMonth.reduce((s, inv) => s + toPkr(inv, inv.totals?.salesTax), 0) + sumNotes(monthlyNotes, 'salesTax');
		const overdue = pastDue.filter((invoice) => round(invoice.grandTotal + (adjusted.get(String(invoice._id)) || 0) - (paid.get(String(invoice._id)) || 0)) > 0).length;
		for (const note of notes) {
			const y = note.documentDate.getUTCFullYear(), m = note.documentDate.getUTCMonth() + 1;
			let bucket = trend.find((row) => row._id.y === y && row._id.m === m);
			if (!bucket) { bucket = { _id: { y, m }, revenue: 0, salesTax: 0, count: 0 }; trend.push(bucket); }
			bucket.revenue += noteSign(note) * toPkr(note, note.revenue);
			bucket.salesTax += noteSign(note) * toPkr(note, note.salesTax);
		}
		trend.sort((a, b) => a._id.y - b._id.y || a._id.m - b._id.m);

		return res.json({
			success: true,
			data: {
				kpis: {
					queueCount: Math.max(0, queueAll.length - invoiced.length),
					draftCount,
					issuedCount,
					cancelledCount,
					monthlyRevenue,
					monthlySalesTax,
					issuedThisMonth: issuedThisMonth.length,
					fbrFailed,
					fbrSubmitted,
					overdue,
				},
				trend: trend.map((t) => ({
					label: new Date(t._id.y, t._id.m - 1, 1).toLocaleString('en-US', { month: 'short', year: '2-digit' }),
					revenue: t.revenue,
					salesTax: t.salesTax,
					count: t.count,
				})),
				fbr: fbrConfig.publicConfig(),
				recentInvoices,
			},
		});
	} catch (error) {
		console.error('Finance Dashboard Error:', error);
		return res.status(500).json({ msg: 'Failed to load finance dashboard' });
	}
};

const toPkr = (invoice, amount = 0) => (amount || 0) * (invoice.currency === 'USD' ? invoice.exchangeRate || 1 : 1);
const noteSign = (note) => note.type === 'credit' ? -1 : 1;
const sumNotes = (notes, field) => notes.reduce((total, note) => total + noteSign(note) * toPkr(note, note[field]), 0);

const buildReport = async (period) => {
	const { start, end } = getPeriodRange(period);

	const invoices = await populateInvoice(
		Invoice.find({
			isActive: true,
			status: 'Issued',
			issuedAt: { $gte: start, $lte: end },
		}).sort({ issuedAt: -1 })
	);

	const forwarded = await Delivery.countDocuments({
		isActive: true,
		forwardedAt: { $gte: start, $lte: end },
	});

	const pendingInvoicing = await Delivery.countDocuments({
		isActive: true,
		status: 'forwarded_to_finance',
	});

	const adjustments = await InvoiceAdjustment.find({ documentDate: { $gte: start, $lte: end } }).lean();
	const sum = (k) => invoices.reduce((s, inv) => s + toPkr(inv, inv.totals?.[k]), 0);
	const totalRevenue = invoices.reduce((s, inv) => s + toPkr(inv, invoiceRevenue(inv)), 0) + sumNotes(adjustments, 'revenue');

	return {
		period,
		start,
		end,
		totals: {
			invoicesIssued: invoices.length,
			totalRevenue,
			totalBilled: invoices.reduce((total, invoice) => total + toPkr(invoice, invoice.grandTotal), 0) + sumNotes(adjustments, 'grandTotal'),
			valueExclST: sum('valueExclST') + sumNotes(adjustments, 'revenue'),
			salesTax: sum('salesTax') + sumNotes(adjustments, 'salesTax'),
			furtherTax: sum('furtherTax') + sumNotes(adjustments, 'furtherTax'),
			fbrReported: invoices.filter((i) => i.fbr?.irn).length,
			forwarded,
			pendingInvoicing,
		},
		invoices,
		adjustments,
	};
};

const getFinanceReport = async (req, res) => {
	try {
		const report = await buildReport(pickPeriod(req.query.period));
		return res.json({ success: true, data: report });
	} catch (error) {
		console.error('Finance Report Error:', error);
		return res.status(500).json({ msg: 'Failed to generate report' });
	}
};

const downloadFinanceReport = async (req, res) => {
	try {
		const period = pickPeriod(req.query.period);
		const report = await buildReport(period);

		res.setHeader(
			'Content-Type',
			'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		);
		res.setHeader(
			'Content-Disposition',
			`attachment; filename=sales-tax-register-${period}.xlsx`
		);

		const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
			stream: res,
			useStyles: true,
		});
		const sheet = workbook.addWorksheet('Sales register');
		sheet.columns = [
			{ header: 'Invoice No', key: 'invoiceNumber', width: 18 },
			{ header: 'Invoice Date', key: 'date', width: 14 },
			{ header: 'FBR IRN', key: 'irn', width: 28 },
			{ header: 'Buyer', key: 'buyer', width: 32 },
			{ header: 'Buyer NTN/CNIC', key: 'ntn', width: 18 },
			{ header: 'Registration', key: 'reg', width: 14 },
			{ header: 'Province', key: 'province', width: 16 },
			{ header: 'Sale Type', key: 'saleType', width: 30 },
			{ header: 'Rate', key: 'rate', width: 12 },
			{ header: 'Currency', key: 'currency', width: 10 },
			{ header: 'Value Excl. ST', key: 'value', width: 16 },
			{ header: 'Sales Tax', key: 'st', width: 14 },
			{ header: 'Further Tax', key: 'ft', width: 14 },
			{ header: 'Total', key: 'total', width: 16 },
			{ header: 'Order No', key: 'orderNumber', width: 16 },
			{ header: 'Issued By', key: 'issuedBy', width: 20 },
		];

		const header = sheet.getRow(1);
		header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
		header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2965' } };
		header.commit();

		report.invoices.forEach((inv) => {
			sheet
				.addRow({
					invoiceNumber: inv.invoiceNumber,
					date: inv.documentDate ? new Date(inv.documentDate).toLocaleDateString('en-GB') : '-',
					irn: inv.fbr?.irn || '-',
					buyer: inv.buyer?.businessName || inv.order?.finalQuote?.account?.accountName || '-',
					ntn: inv.buyer?.ntnCnic || '-',
					reg: inv.buyer?.registrationType || '-',
					province: inv.buyer?.province || '-',
					saleType: inv.tax?.saleType || '-',
					rate: inv.tax?.rate || '-',
					currency: inv.currency,
					value: inv.totals?.valueExclST || inv.subtotal || 0,
					st: inv.totals?.salesTax || 0,
					ft: inv.totals?.furtherTax || 0,
					total: inv.grandTotal || 0,
					orderNumber: inv.order?.orderNumber || '-',
					issuedBy: inv.issuedBy?.name || '-',
				})
				.commit();
		});

		for (const note of report.adjustments) {
			const sign = noteSign(note);
			sheet.addRow({
				invoiceNumber: `${note.type === 'credit' ? 'Credit' : 'Debit'} note`,
				date: note.documentDate.toISOString().slice(0, 10), irn: note.irn, currency: note.currency,
				value: sign * note.revenue, st: sign * note.salesTax, ft: sign * note.furtherTax,
				total: sign * note.grandTotal, orderNumber: note.originalIrn,
			}).commit();
		}
		await workbook.commit();
	} catch (error) {
		console.error('Finance Excel Error:', error);
		if (!res.headersSent) {
			return res.status(500).json({ msg: 'Failed to download report' });
		}
	}
};

/* ------------------------------------------------------------------ */
/* FBR Digital Invoicing                                               */
/* ------------------------------------------------------------------ */

const getFbrConfig = async (req, res) => {
	return res.json({
		success: true,
		data: {
			...fbrConfig.publicConfig(),
			saleTypes: Object.values(SALE_TYPES),
			provinces: PROVINCES,
			uoms: ['Numbers, pieces, units', 'KG', 'Liter', 'Meter', 'Square Metre', 'Dozen', 'Pair', 'Set', 'Ton', 'Gram', 'Carat', 'Bag', 'Packs'],
		},
	});
};

const getFbrScenarios = async (req, res) => {
	try {
		const env = fbrConfig.env();
		const runs = await FbrSubmission.aggregate([
			{ $match: { source: 'scenario_test', environment: env } },
			{ $sort: { createdAt: -1 } },
			{
				$group: {
					_id: { scenarioId: '$scenarioId', mode: '$mode' },
					last: { $first: '$$ROOT' },
					passed: { $max: { $cond: ['$ok', 1, 0] } },
				},
			},
		]);
		const invoicePosts = await FbrSubmission.aggregate([
			{ $match: { source: 'invoice', environment: env, mode: 'post', ok: true } },
			{ $group: { _id: '$scenarioId', count: { $sum: 1 }, lastIrn: { $last: '$irn' } } },
		]);
		const byKey = {};
		runs.forEach((r) => {
			byKey[`${r._id.scenarioId}:${r._id.mode}`] = r;
		});
		const invByScenario = Object.fromEntries(invoicePosts.map((r) => [r._id, r]));

		const data = SCENARIOS.map((s) => {
			const v = byKey[`${s.id}:validate`];
			const p = byKey[`${s.id}:post`];
			const posted = Boolean(p?.passed) || Boolean(invByScenario[s.id]);
			return {
				id: s.id,
				title: s.title,
				saleType: SALE_TYPES[s.saleTypeKey].saleType,
				buyerRegistrationType: s.buyer,
				status: posted ? 'passed' : v?.passed ? 'validated' : p || v ? 'failed' : 'pending',
				lastValidate: v
					? { ok: v.last.ok, at: v.last.createdAt, errorCode: v.last.errorCode, error: v.last.error }
					: null,
				lastPost: p
					? { ok: p.last.ok, at: p.last.createdAt, irn: p.last.irn, errorCode: p.last.errorCode, error: p.last.error }
					: null,
				invoicesPosted: invByScenario[s.id]?.count || 0,
			};
		});
		return res.json({ success: true, environment: env, data });
	} catch (error) {
		console.error('FBR Scenarios Error:', error);
		return res.status(500).json({ msg: 'Failed to load FBR scenarios' });
	}
};

const runFbrScenario = async (req, res) => {
	try {
		if (fbrConfig.env() !== 'sandbox') {
			return res.status(400).json({ msg: 'Scenario tests only run against the FBR sandbox' });
		}
		const s = SCENARIOS.find((x) => x.id === req.params.id);
		if (!s) return res.status(404).json({ msg: 'Unknown scenario' });
		const mode = req.body?.mode === 'post' ? 'post' : 'validate';
		const out = await transmit({
			mode,
			doc: scenarioDoc(s),
			userId: req.user.id,
			source: 'scenario_test',
		});
		const status = out.result.ok ? 200 : 422;
		return res.status(status).json({
			success: out.result.ok,
			msg: out.result.ok
				? mode === 'post'
					? `${s.id} posted to FBR sandbox â€” IRN ${out.result.irn}`
					: `${s.id} passed FBR validation`
				: out.errors?.[0] || out.result.error || 'FBR rejected the scenario',
			fbr: out.result,
			request: out.payload,
		});
	} catch (error) {
		console.error('FBR Scenario Error:', error);
		return res.status(500).json({ msg: 'Failed to run scenario' });
	}
};

const getFbrSubmissions = async (req, res) => {
	try {
		const filter = {};
		if (req.query.invoice) filter.invoice = req.query.invoice;
		if (req.query.scenarioId) filter.scenarioId = req.query.scenarioId;
		const rows = await FbrSubmission.find(filter)
			.sort({ createdAt: -1 })
			.limit(Math.min(Number(req.query.limit) || 50, 200))
			.populate('invoice', 'invoiceNumber')
			.populate('createdBy', 'name');
		return res.json({ success: true, data: rows });
	} catch (error) {
		return res.status(500).json({ msg: 'Failed to load FBR log' });
	}
};

const getFbrReference = async (req, res) => {
	try {
		const data = await fbrClient.reference(req.params.name, req.query);
		return res.json({ success: true, data });
	} catch (error) {
		return res.status(502).json({ msg: error.message || 'FBR reference lookup failed' });
	}
};

const checkBuyerRegistration = async (req, res) => {
	try {
		const regNo = String(req.query.regNo || '').trim();
		if (!regNo) return res.status(400).json({ msg: 'Registration number is required' });
		const data = await fbrClient.registrationType(regNo);
		return res.json({ success: true, data });
	} catch (error) {
		return res.status(502).json({ msg: error.message || 'FBR registration lookup failed' });
	}
};

module.exports = {
	createInvoiceFromDelivery,
	getInvoices,
	getInvoiceById,
	updateInvoice,
	validateInvoiceWithFbr,
	reconcileFbrInvoice,
	issueInvoice,
	cancelInvoice,
	downloadInvoicePdf,
	getFinanceQueue,
	getFinanceDashboard,
	getFinanceReport,
	downloadFinanceReport,
	getFbrConfig,
	getFbrScenarios,
	runFbrScenario,
	getFbrSubmissions,
	getFbrReference,
	saveProductTaxProfile,
	checkBuyerRegistration,
};
