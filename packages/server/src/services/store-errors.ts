export class ConflictError extends Error {
  readonly code = 'CONFLICT';
  readonly latest?: unknown;
  constructor(message: string, latest?: unknown) {
    super(message);
    this.name = 'ConflictError';
    this.latest = latest;
  }
}

export class NotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends Error {
  readonly code = 'INVALID_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

