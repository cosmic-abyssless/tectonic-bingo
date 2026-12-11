// Dormant mode (docs/fly-and-dormant-plan.md): between Bingos the site stays up but read-only, and the background work
// that calls out to Wise Old Man, Discord and the rest stops, so a small machine can sleep when nobody's looking.

/** SITE_DORMANT=true: only Site Admins can write (middleware/dormant.ts), and every integration's gate reads "off". */
export function siteDormant(env: Record<string, string | undefined> = process.env): boolean {
  return env.SITE_DORMANT === "true";
}

export const SITE_DORMANT_MESSAGE = "The site is resting between bingos. It's read-only until the next one.";
