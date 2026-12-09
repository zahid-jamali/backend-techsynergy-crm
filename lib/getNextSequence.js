// utils/getNextSequence.js
const Counter = require('../models/Counter');

const getNextSequence = async (name, session) => {
	const counter = await Counter.findOneAndUpdate(
		{ name },
		{ $inc: { seq: 1 } },
		{ new: true, upsert: true, session }
	);

	return counter.seq;
};

module.exports = getNextSequence;
