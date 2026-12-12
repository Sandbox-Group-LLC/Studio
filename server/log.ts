function line(message: string, source: string): string {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  return `${formattedTime} [${source}] ${message}`;
}

export function log(message: string, source = "express") {
  console.log(line(message, source));
}

/**
 * Same line, on stderr. For what has to be noticed rather than reread: so far,
 * a database this process cannot reach.
 */
export function logError(message: string, source = "express") {
  console.error(line(message, source));
}
