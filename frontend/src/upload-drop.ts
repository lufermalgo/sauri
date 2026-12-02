/**
 * A file dropped anywhere in the window, waiting for the upload sheet to pick it up (the sheet may not be open yet).
 */
let pending: File | null = null;
const listeners = new Set<() => void>();

export function offerUploadFile(file: File): void {
  pending = file;
  listeners.forEach((listener) => listener());
}

/** The waiting file, once: the caller owns it from now on. */
export function takeUploadFile(): File | null {
  const file = pending;
  pending = null;
  return file;
}

export function onUploadFileOffered(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
