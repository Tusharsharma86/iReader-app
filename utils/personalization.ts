import AsyncStorage from '@react-native-async-storage/async-storage';
import { entityBoostScore } from './entityFollowStore';
import { importanceDecayScore, importanceDecay, storyBreadth } from './importance';

const PROFILE_KEY = '@ireader_profile';

const userProfile = {
  topicAffinity: {} as Record<string, number>,
  sourceAffinity: {} as Record<string, number>,
  skippedTopics: new Set<string>(),
  openedArticles: new Set<string>(),
};

const STOP_WORDS = new Set([
  'the','a','an','in','on','at','to','for','of','and','or','but','is','are',
  'was','were','be','been','being','have','has','had','do','does','did','will',
  'would','could','should','may','might','shall','can','need','dare','ought',
  'used','with','as','by','from','into','through','during','before','after',
  'above','below','between','out','off','over','under','again','further','then',
  'once','it','its','this','that','these','those','i','you','he','she','we',
  'they','what','which','who','whom','when','where','why','how','all','both',
  'each','few','more','most','other','some','such','no','not','only','same',
  'so','than','too','very','just','up','down','about','says','said',
]);

function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\W+/)
    .filter(w => w.length > 3 && !STOP_WORDS.has(w));
}

export function saveProfile(): void {
  try {
    const data = JSON.stringify({
      topicAffinity: userProfile.topicAffinity,
      sourceAffinity: userProfile.sourceAffinity,
    });
    AsyncStorage.setItem(PROFILE_KEY, data).catch(() => {});
  } catch(e) {}
}

export async function loadProfile(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(PROFILE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      Object.assign(userProfile.topicAffinity, data.topicAffinity || {});
      Object.assign(userProfile.sourceAffinity, data.sourceAffinity || {});
    }
  } catch(e) {}
}

export function trackArticleOpen(story: any): void {
  userProfile.openedArticles.add(story.id);

  const keywords = extractKeywords(story.headline ?? '');
  keywords.forEach(kw => {
    userProfile.topicAffinity[kw] = Math.min(50, (userProfile.topicAffinity[kw] ?? 0) + 1);
  });

  const source = story.sources?.[0]?.name?.toLowerCase();
  if (source) {
    userProfile.sourceAffinity[source] = Math.min(50, (userProfile.sourceAffinity[source] ?? 0) + 1);
  }

  saveProfile();
}

export function trackSkip(story: any): void {
  const keywords = extractKeywords(story.headline ?? '');
  keywords.forEach(kw => {
    userProfile.topicAffinity[kw] = Math.max(-10, (userProfile.topicAffinity[kw] ?? 0) - 0.5);
  });
}

// Stronger-intent signals — opening a Deep Dive or saving a story is a much
// clearer interest signal than a tap, so they carry heavier weight.
export function trackDeepDive(story: any): void {
  userProfile.openedArticles.add(story.id);
  extractKeywords(story.headline ?? '').forEach(kw => {
    userProfile.topicAffinity[kw] = Math.min(60, (userProfile.topicAffinity[kw] ?? 0) + 3);
  });
  const source = story.sources?.[0]?.name?.toLowerCase();
  if (source) userProfile.sourceAffinity[source] = Math.min(60, (userProfile.sourceAffinity[source] ?? 0) + 2);
  saveProfile();
}

export function trackSave(story: any): void {
  extractKeywords(story.headline ?? '').forEach(kw => {
    userProfile.topicAffinity[kw] = Math.min(60, (userProfile.topicAffinity[kw] ?? 0) + 2.5);
  });
  saveProfile();
}

export function rankStories(stories: any[]): any[] {
  // Even with no learned profile, explicit star ratings should still rank.
  const hasInterest = stories.some(s => (s._interestBonus ?? 0) > 0);
  if (userProfile.openedArticles.size === 0 && !hasInterest) {
    // No profile and no stars — preserve server order
    return stories;
  }

  return stories
    .map(story => {
      const keywords = extractKeywords(story.headline ?? '');
      const personalScore = keywords.reduce(
        (sum, kw) => sum + (userProfile.topicAffinity[kw] ?? 0),
        0,
      );
      const source = story.sources?.[0]?.name?.toLowerCase();
      const sourceScore = source ? (userProfile.sourceAffinity[source] ?? 0) : 0;
      const names: string[] = (story.sources ?? []).map((s: any) => s?.name ?? '');
      const articleCount: number = story._articleCount ?? names.length ?? 1;
      const isRail = Boolean(story._isRail);
      const categoryBonus: number = story._categoryBonus ?? 0;
      const interestBonus: number = story._interestBonus ?? 0;

      const hoursOld = Math.max(0, (Date.now() - new Date(story.publishedAt ?? 0).getTime()) / 3_600_000);

      // Same importance x decay as the other tabs; wide stories decay slower.
      const freshnessMult = importanceDecay(storyBreadth(names.length, articleCount, isRail), hoursOld);
      const importance = importanceDecayScore(names, articleCount, hoursOld, isRail) * 3;

      const affinityScore = (personalScore + sourceScore) * 0.5
        + categoryBonus
        + interestBonus;

      // Exploration: stochastic nudge + novelty bonus for stories whose
      // keywords we have no affinity for yet — keeps For You from tunnelling.
      const novelty = personalScore === 0 ? 4 : 0;
      const exploration = Math.random() * 4 + novelty;

      // Interest bonus partially survives freshness decay so a 5★ topic stays
      // pinned high even when older than learned affinity would tolerate.
      // Entity boost decays with age — a flat boost let 9-day-old articles
      // about followed entities outrank fresh news (zombie articles).
      const entityBoost = entityBoostScore(story.headline ?? '', story.aiSummary ?? story.summary ?? '') * freshnessMult;

      const finalScore = affinityScore * freshnessMult
        + importance
        + interestBonus * 0.4
        + exploration
        + entityBoost;

      return { ...story, _score: finalScore };
    })
    .sort((a, b) => b._score - a._score);
}

export function rankStoriesStandard(stories: any[]): any[] {
  // Importance x decay only — no flat freshness bonus, so a story many
  // outlets carried yesterday isn't buried under one-outlet items from the
  // last hour. Callers pass distinct publishers as `sources`, the newest
  // report's time as `publishedAt`, `_articleCount` and `_isRail`.
  return stories
    .map(story => {
      const names: string[] = (story.sources ?? []).map((s: any) => s?.name ?? '');
      const articleCount: number = story._articleCount ?? names.length ?? 1;
      const isRail = Boolean(story._isRail);
      const hoursOld = Math.max(0, (Date.now() - new Date(story.publishedAt ?? 0).getTime()) / 3_600_000);
      const base = importanceDecayScore(names, articleCount, hoursOld, isRail);
      const decay = importanceDecay(storyBreadth(names.length, articleCount, isRail), hoursOld);
      // Followed people/companies: a nudge that fades with the story.
      const entityBoost = entityBoostScore(story.headline ?? '', story.aiSummary ?? story.summary ?? '') * decay * 0.25;
      return { ...story, _score: base + entityBoost };
    })
    .sort((a, b) => b._score - a._score);
}
