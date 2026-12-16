/**
 * Ambient declarations for optional peer dependencies. These packages are
 * lazy-loaded at runtime; declaring them as `any` keeps the compiler happy
 * without forcing them as installed deps.
 *
 * Real types come from the packages themselves when users install them.
 */

declare module 'sqlite-vec';
declare module 'pdf-parse';
declare module 'pg';
