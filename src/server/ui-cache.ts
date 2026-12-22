// How long a browser may keep the UI's files. Built files under /assets/ have a hash
// of their content in the name, so they never change. index.html names them, so the
// browser must ask for it every time, or it would show the old app after an update.

/** The Cache-Control header for a UI file, by the URL path of the file that is sent. */
export const uiCacheControl = (file: string): string =>
  /^\/assets\/.+-[\w-]{8,}\.\w+$/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache';
