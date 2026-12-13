/**
 * The request cannot be carried out as asked: an unknown id, a span that does
 * not fit its session, a row only the user may change. The message is written
 * for whoever made the request, so that they can correct it.
 */
export class InputError extends Error {}
