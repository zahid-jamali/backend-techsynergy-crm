const config = require('./config');
const { parseRate, round2 } = require('./tax');

const blankIfZero = (v) => (v === '' || v === null || v === undefined ? '' : v);

/**
 * Build the PRAL DI request body from a normalized invoice.
 * Amounts are converted to PKR with `exchangeRate` (FBR only accepts PKR).
 */
const buildPayload = (doc) => {
	const seller = config.seller();
	const fx = Number(doc.exchangeRate) > 0 ? Number(doc.exchangeRate) : 1;
	const pkr = (n) => round2((Number(n) || 0) * fx);
	const tax = doc.tax || {};

	const payload = {
		invoiceType: doc.invoiceType || 'Sale Invoice',
		invoiceDate: doc.invoiceDate,
		sellerNTNCNIC: seller.ntnCnic,
		sellerBusinessName: seller.businessName,
		sellerProvince: seller.province,
		sellerAddress: seller.address,
		buyerNTNCNIC: (doc.buyer?.ntnCnic || '').trim(),
		buyerBusinessName: (doc.buyer?.businessName || '').trim(),
		buyerProvince: doc.buyer?.province || '',
		buyerAddress: (doc.buyer?.address || '').trim(),
		buyerRegistrationType: doc.buyer?.registrationType || 'Unregistered',
		invoiceRefNo: doc.invoiceRefNo || '',
	};

	if (config.env() === 'sandbox' && doc.scenarioId) {
		payload.scenarioId = doc.scenarioId;
	}

	payload.items = (doc.lines || []).map((l) => {
		const lineTax = l.tax || tax;
		const { percent, perUnit } = parseRate(lineTax.rate);
		const value = pkr(l.valueExclST);
		const fixed = pkr(l.fixedNotifiedValue);
		const base = /3rd schedule/i.test(lineTax.saleType || '') && fixed > 0 ? fixed : value;
		const salesTax = fx !== 1 && perUnit > 0
			? round2(base * percent / 100 + perUnit * Number(l.quantity) * (1 + percent / 100))
			: pkr(l.salesTax);
		const furtherTax = pkr(l.furtherTax);
		const extraTax = pkr(l.extraTax);
		const fed = pkr(l.fedPayable);
		return {
		hsCode: (l.hsCode || '').trim(),
		productDescription: (l.productDescription || '').trim().slice(0, 500),
		rate: lineTax.rate,
		uoM: l.uoM,
		quantity: Number(l.quantity) || 0,
		totalValues: round2(value + salesTax + furtherTax + extraTax + fed),
		valueSalesExcludingST: value,
		fixedNotifiedValueOrRetailPrice: fixed,
		salesTaxApplicable: salesTax,
		salesTaxWithheldAtSource: pkr(l.salesTaxWithheldAtSource),
		extraTax: (l.tax ? /exempt|zero.?rate|reduced rate/i.test(lineTax.saleType) : tax.extraTaxBlank) && !extraTax ? '' : extraTax,
		furtherTax,
		sroScheduleNo: blankIfZero(lineTax.sroScheduleNo),
		fedPayable: fed,
		discount: pkr(l.discount),
		saleType: lineTax.saleType,
		sroItemSerialNo: blankIfZero(lineTax.sroItemSerialNo),
		};
	});

	return payload;
};

const payloadLedgerTotals = (payload) => {
	const sum = (field) => round2((payload?.items || []).reduce((total, item) => total + Number(item[field] || 0), 0));
	return {
		revenue: sum('valueSalesExcludingST'),
		salesTax: round2(sum('salesTaxApplicable') + sum('extraTax') + sum('furtherTax')),
		fed: sum('fedPayable'),
	};
};

/** Local pre-flight checks so finance gets a readable error before calling FBR. */
const preflight = (payload) => {
	const errors = [];
	const s = config.seller();
	if (!config.token()) errors.push(`FBR ${config.env()} token is not configured on the server`);
	if (!s.ntnCnic) errors.push('Seller NTN/CNIC (FBR_SELLER_NTN) is not configured');
	if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.invoiceDate || '')) errors.push('Invoice date must be YYYY-MM-DD');
	if (!payload.buyerBusinessName) errors.push('Buyer business name is required');
	if (!payload.buyerProvince) errors.push('Buyer province is required');
	if (!payload.buyerAddress) errors.push('Buyer address is required');
	if (payload.buyerRegistrationType === 'Registered') {
		const id = payload.buyerNTNCNIC.replace(/-/g, '');
		if (!/^[A-Za-z0-9]{7}$|^\d{13}$/.test(id)) {
			errors.push('Registered buyer needs a 7-digit NTN or 13-digit CNIC');
		}
	} else if (payload.buyerNTNCNIC && !/^[A-Za-z0-9]{7}$|^\d{13}$/.test(payload.buyerNTNCNIC.replace(/-/g, ''))) {
		errors.push('Buyer NTN/CNIC must be 7 (NTN) or 13 (CNIC) digits');
	}
	if (!payload.items.length) errors.push('Invoice has no line items');
	payload.items.forEach((it, i) => {
		const n = i + 1;
		if (!/^\d{4}\.\d{4}$/.test(it.hsCode)) errors.push(`Line ${n}: HS code must look like 0000.0000`);
		if (!it.productDescription) errors.push(`Line ${n}: description is required`);
		if (!it.uoM) errors.push(`Line ${n}: unit of measure is required`);
		if (!(it.quantity > 0)) errors.push(`Line ${n}: quantity must be greater than zero`);
		if (!(it.valueSalesExcludingST > 0)) errors.push(`Line ${n}: value excluding sales tax must be greater than zero`);
	});
	return errors;
};

const parseResponse = (httpStatus, body, responseKind = 'json') => {
	const v = body?.validationResponse || {};
	const items = Array.isArray(v.invoiceStatuses) ? v.invoiceStatuses : [];
	const itemErrors = items
		.filter((s) => s.statusCode && s.statusCode !== '00')
		.map((s) => ({ itemSNo: s.itemSNo, errorCode: s.errorCode, error: s.error }));
	const headerValid = String(v.statusCode) === '00' && /^valid$/i.test(String(v.status || ''));
	const ok = httpStatus === 200 && headerValid && itemErrors.length === 0;
	const firstErr = itemErrors[0];
	return {
		ok,
		httpStatus,
		responseKind,
		irn: body?.invoiceNumber || null,
		dated: body?.dated || null,
		statusCode: v.statusCode || null,
		status: v.status || null,
		errorCode: v.errorCode || firstErr?.errorCode || (responseKind === 'invalid_json' ? 'INVALID_FBR_RESPONSE' : null),
		error: v.error || firstErr?.error || (ok ? '' : responseKind === 'invalid_json'
			? `FBR returned an unreadable response (HTTP ${httpStatus}). Check the submission in IRIS before retrying a post.`
			: `FBR returned HTTP ${httpStatus}`),
		itemErrors,
		itemNumbers: items.map((s) => ({ itemSNo: s.itemSNo, invoiceNo: s.invoiceNo })),
	};
};

const parseGatewayBody = (text) => {
	try {
		return { json: JSON.parse(text), responseKind: 'json' };
	} catch {
		const raw = text.slice(0, 2000);
		// PRAL emits a trailing comma after sourceInvoiceNo on some reason rejections.
		const repaired = text.replace(/("sourceInvoiceNo"\s*:\s*""\s*),\s*}\s*$/, '$1}');
		if (repaired !== text) {
			try {
				const json = JSON.parse(repaired);
				const result = json.validationResponse;
				if (result?.statusCode === '01' && result.status === 'Invalid' &&
					['0027', '0028'].includes(result.errorCode) && !json.invoiceNumber && result.invoiceStatuses === null) {
					return { json, raw, responseKind: 'repaired_rejection' };
				}
			} catch { /* A malformed success or unknown response stays unconfirmed. */ }
		}
		return { json: null, raw, responseKind: 'invalid_json' };
	}
};

const isDefinitiveRejection = (result) => result.httpStatus === 200 &&
	String(result.statusCode) === '01' && /^invalid$/i.test(String(result.status || '')) &&
	/^\d{4}$/.test(String(result.errorCode || '')) && result.errorCode !== '0510' &&
	!result.irn && !result.itemNumbers?.some((item) => item.invoiceNo);

// These errors occur before an HTTP request can be sent on a connection.
const connectionErrors = new Set([
	'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
	'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
]);

const request = async (url, { method = 'GET', body } = {}) => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), config.timeoutMs());
	let receivedHeaders = false;
	try {
		const res = await fetch(url, {
			method,
			redirect: 'error',
			headers: {
				Authorization: `Bearer ${config.token()}`,
				Accept: 'application/json',
				...(body ? { 'Content-Type': 'application/json' } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: controller.signal,
		});
		receivedHeaders = true;
		return { status: res.status, ...parseGatewayBody(await res.text()) };
	} catch (err) {
		const timedOut = err.name === 'AbortError';
		const causes = err.cause?.errors?.length ? err.cause.errors : [err.cause];
		const codes = [...new Set(causes.map((cause) => cause?.code).filter((code) => /^[A-Z0-9_]{2,60}$/.test(code || '')))];
		const beforeSend = !receivedHeaders && !timedOut && causes.every((cause) => connectionErrors.has(cause?.code));
		const errorCode = timedOut ? 'FBR_TIMEOUT' : codes[0] || 'FBR_TRANSPORT_ERROR';
		const guidance = body && url === config.urls().post && !beforeSend
			? 'Check this submission in IRIS before retrying.'
			: 'Check connectivity from the backend server and retry.';
		console.warn('FBR transport failure', { endpoint: new URL(url).pathname, method, errorCode, codes, beforeSend });
		return {
			status: 0,
			responseKind: beforeSend ? 'connection_error' : 'transport_error',
			json: {
				validationResponse: {
					errorCode,
					error: `${beforeSend ? 'Could not connect to FBR' : 'No confirmed response from FBR'} (${codes.join(', ') || errorCode}). ${guidance}`,
				},
			},
		};
	} finally {
		clearTimeout(timer);
	}
};

/** mode: 'validate' | 'post' */
const send = async (mode, payload) => {
	const url = mode === 'post' ? config.urls().post : config.urls().validate;
	const { status, json, raw, responseKind } = await request(url, { method: 'POST', body: payload });
	return { result: parseResponse(status, json, responseKind), raw: raw === undefined ? json : { raw }, url };
};

const ALLOWED_REFERENCE = {
	provinces: 'v1/provinces',
	doctypecode: 'v1/doctypecode',
	itemdesccode: 'v1/itemdesccode',
	sroitemcode: 'v1/sroitemcode',
	transtypecode: 'v1/transtypecode',
	uom: 'v1/uom',
	SroSchedule: 'v1/SroSchedule',
	SaleTypeToRate: 'v2/SaleTypeToRate',
	HS_UOM: 'v2/HS_UOM',
	SROItem: 'v2/SROItem',
};

const reference = async (name, query = {}) => {
	const path = ALLOWED_REFERENCE[name];
	if (!path) throw new Error('Unknown reference list');
	const qs = new URLSearchParams(
		Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined && v !== ''))
	).toString();
	const { status, json } = await request(`${config.urls().reference}/${path}${qs ? `?${qs}` : ''}`);
	if (status !== 200 || json === null) throw new Error(`FBR reference API did not return usable JSON (HTTP ${status})`);
	return json;
};

/** Check buyer registration (Get_Reg_Type). */
const registrationType = async (registrationNo) => {
	const { status, json } = await request(`${config.urls().dist}/Get_Reg_Type`, {
		method: 'POST',
		body: { Registration_No: registrationNo },
	});
	if (status !== 200 || json === null) throw new Error(`FBR registration lookup did not return usable JSON (HTTP ${status})`);
	return json;
};

module.exports = { buildPayload, payloadLedgerTotals, preflight, send, reference, registrationType, parseResponse, isDefinitiveRejection };
