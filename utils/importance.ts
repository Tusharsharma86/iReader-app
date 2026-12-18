// Importance-weighted decay. Same formula as the server's
// importanceDecayScore (iReader artifacts/api-server/src/routes/news.ts):
// weight grows with distinct outlets and the best outlet's standing, and the
// half-life grows with breadth. A story eight outlets ran two days ago stays
// above a fresh one-outlet item; ordinary news fades within hours.

const TIER_1 = new Set(['Reuters', 'AP', 'Associated Press', 'BBC', 'BBC World', 'AFP', 'Bloomberg',
  'The New York Times', 'NYT World', 'The Washington Post', 'Financial Times', 'The Wall Street Journal', 'The Guardian']);
const TIER_2 = new Set(['TechCrunch', 'The Verge', 'Ars Technica', 'Wired', 'CNBC', 'CNBC TV18', 'CNN',
  'Al Jazeera', 'NPR', 'NPR World', 'Forbes', 'Time', 'NDTV', 'Hindustan Times', 'The Hindu', 'Indian Express',
  'Economic Times', 'Livemint', 'Mint', 'The Print', 'Scroll.in', 'India Today', 'Times of India']);

export function sourceWeight(name?: string | null): number {
  if (!name) return 0.3;
  if (TIER_1.has(name)) return 1.0;
  if (TIER_2.has(name)) return 0.7;
  return 0.3;
}

export function halfLifeHours(breadth: number): number {
  return 6 * (1 + Math.log2(Math.max(1, breadth)));
}

export function storyBreadth(publishers: number, articleCount: number, isRail = false): number {
  if (isRail) return 1;
  const pubs = Math.max(1, publishers);
  return pubs + 0.3 * Math.max(0, articleCount - pubs);
}

/** Decay multiplier (1 → 0) for a story of this breadth and age. */
export function importanceDecay(breadth: number, hoursOld: number): number {
  return Math.pow(0.5, Math.max(0, hoursOld) / halfLifeHours(breadth));
}

/**
 * publisherNames: distinct outlets covering the story (one for a single or rail).
 * articleCount: reports in the cluster. hoursOld: age of the NEWEST report.
 */
export function importanceDecayScore(publisherNames: string[], articleCount: number, hoursOld: number, isRail = false): number {
  const names = [...new Set(publisherNames.filter(Boolean))];
  const breadth = storyBreadth(names.length, articleCount, isRail);
  const quality = names.length ? names.reduce((m, n) => Math.max(m, sourceWeight(n)), 0) : 0.3;
  const base = isRail ? 2.6 : 2 + 3 * Math.log2(breadth);
  return base * (0.7 + 0.3 * quality) * importanceDecay(breadth, hoursOld);
}
