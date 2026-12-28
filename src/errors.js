export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (id) => new AppError(404, 'order_not_found', `No order with id ${id}`);
export const conflict = (code, message) => new AppError(409, code, message);
