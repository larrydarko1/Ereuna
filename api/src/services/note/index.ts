/**
 * note — a user's own notes against a symbol. One module; the barrel is here so
 * route-layer imports address the domain rather than the file.
 *
 * Owns: a user's notes on a symbol.
 * Does NOT own: whether the symbol exists (services/market).
 */
export * from '@/services/note/note-crud.js';
