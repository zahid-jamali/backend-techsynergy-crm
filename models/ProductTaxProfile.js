const { Schema, model } = require('mongoose');

const lineTaxSchema = new Schema({
	saleType: { type: String, required: true },
	transactionTypeId: { type: String, required: true },
	rate: { type: String, required: true },
	rateId: { type: String, required: true },
	sroScheduleNo: { type: String, default: '' },
	sroId: { type: String, default: '' },
	sroItemSerialNo: { type: String, default: '' },
}, { _id: false });

const profileSchema = new Schema({
	_id: String,
	hsCode: { type: String, required: true },
	uoM: { type: String, required: true },
	tax: { type: lineTaxSchema, required: true },
}, { timestamps: true });

module.exports = { ProductTaxProfile: model('ProductTaxProfile', profileSchema), lineTaxSchema };
