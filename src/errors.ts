export class HttpError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function validationError(message: string, details?: unknown): HttpError {
  return new HttpError(400, 'validation_error', message, details);
}

export function notFound(code: string, message: string, details?: unknown): HttpError {
  return new HttpError(404, code, message, details);
}

export function forbidden(message: string, details?: unknown): HttpError {
  return new HttpError(403, 'forbidden', message, details);
}

export function conflict(code: string, message: string, details?: unknown): HttpError {
  return new HttpError(409, code, message, details);
}

export function unauthorized(message = 'Missing or invalid bearer token'): HttpError {
  return new HttpError(401, 'unauthorized', message);
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof HttpError;
}
