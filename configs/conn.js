const mongoose = require("mongoose");

let pendingConnection;

const connectDB = async () => {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not defined");

  pendingConnection ??= mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 })
    .then(({ connection }) => connection)
    .finally(() => { pendingConnection = undefined; });
  return pendingConnection;
};

module.exports = connectDB;
