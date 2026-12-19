// Errors every command can throw. The CLI and the server map them to exit codes and HTTP statuses.

/** Thrown for bad input. The CLI exits with code 2 and the server answers 400. */
export class UsageError extends Error {}

/** Thrown when a requested item does not exist. The CLI exits with code 3 and the server answers 404. */
export class NotFoundError extends Error {}
