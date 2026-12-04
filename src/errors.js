class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const badRequest = (msg, details) => new HttpError(400, msg, details);
const notFound = (msg) => new HttpError(404, msg);
const conflict = (msg, details) => new HttpError(409, msg, details);

/** Express error handler: turns HttpErrors and SQL Server constraint errors into JSON responses. */
function errorHandler(err, req, res, _next) {
  let status = err.status || 500;
  let message = err.message || 'Internal error';
  const sqlNumber = err.number || (err.originalError && err.originalError.info && err.originalError.info.number);
  if (!err.status && sqlNumber) {
    if (sqlNumber === 2627 || sqlNumber === 2601) status = 409; // duplicate key
    else if (sqlNumber === 547 || sqlNumber === 515 || sqlNumber === 8152 || sqlNumber === 245) status = 400; // FK/check, NULL, too long, bad value
  }
  if (status >= 500) console.error(err);
  res.status(status).json({ error: message, details: err.details });
}

module.exports = { HttpError, badRequest, notFound, conflict, errorHandler };
