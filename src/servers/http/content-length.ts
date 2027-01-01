/** How long a request's body is as its headers say, which the server holds the body to; undefined when they do not. */
export const contentLength = (headers: Headers): number | undefined => {
  const value = headers.get('content-length');
  return value !== null && /^\d+$/.test(value.trim()) ? Number(value) : undefined;
};
