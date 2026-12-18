import type { Story } from '../types';
import { entityBoostScore } from './entityFollowStore';
import { importanceDecayScore, importanceDecay, storyBreadth } from './importance';

const PROFILE_KEY = '@ireader_profile';

const userProfile = {
  topicAffinity: {} as Record<string, number>,
  sourceAffinity: {} as Record<string, number>,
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
  return text.toLowerCase().split(/\W+/).filter(w => w.length > 3 && !STOP_WORDS.has(w));
}

export function loadProfile(): void {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      Object.assign(userProfile.topicAffinity, data.topicAffinity || {});
      Object.assign(userProfile.sourceAffinity, data.sourceAffinity || {});
    }
  } catch {}
}

function saveProfile(): void {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({
      topicAffinity: userProfile.topicAffinity,
      sourceAffinity: userProfile.sourceAffinity,
    }));
  } catch {}
}

export function trackArticleOpen(story: Story): void {
  userProfile.openedArticles.add(story.id);
  extractKeywords(story.headline ?? '').forEach(kw => {
    userProfile.topicAffinity[kw] = Math.min(50, (userProfile.topicAffinity[kw] ?? 0) + 1);
  });
  const source = story.sources?.[0]?.name?.toLowerCase();
  if (source) userProfile.sourceAffinity[source] = Math.min(50, (userProfile.sourceAffinity[source] ?? 0) + 1);
  saveProfile();
}

export function trackSkip(story: Story): void {
  extractKeywords(story.headline ?? '').forEach(kw => {
    userProfile.topicAffinity[kw] = Math.max(-10, (userProfile.topicAffinity[kw] ?? 0) - 0.5);
  });
}

// Stronger-intent signals. Opening a Deep Dive or saving a story is a much
// clearer interest signal than a tap, so they carry heavier weight.
export function trackDeepDive(story: Story): void {
  userProfile.openedArticles.add(story.id);
  extractKeywords(story.headline ?? '').forEach(kw => {
    userProfile.topicAffinity[kw] = Math.min(60, (userProfile.topicAffinity[kw] ?? 0) + 3);
  });
  const source = story.sources?.[0]?.name?.toLowerCase();
  if (source) userProfile.sourceAffinity[source] = Math.min(60, (userProfile.sourceAffinity[source] ?? 0) + 2);
  saveProfile();
}

export function trackSave(story: Story): void {
  extractKeywords(story.headline ?? '').forEach(kw => {
    userProfile.topicAffinity[kw] = Math.min(60, (userProfile.topicAffinity[kw] ?? 0) + 2.5);
  });
  saveProfile();
}

// Personalized ranking — used for "For You" tab
export function rankStories(stories: Story[]): Story[] {
  // Even with no learned profile, explicit star ratings should still rank.
  const hasInterest = stories.some(s => ((s as any)._interestBonus ?? 0) > 0);
  if (userProfile.openedArticles.size === 0 && !hasInterest) return stories;
  return stories
    .map(story => {
      const keywords = extractKeywords(story.headline ?? '');
      const personalScore = keywords.reduce((sum, kw) => sum + (userProfile.topicAffinity[kw] ?? 0), 0);
      const source = story.sources?.[0]?.name?.toLowerCase();
      const sourceScore = source ? (userProfile.sourceAffinity[source] ?? 0) : 0;
      const names: string[] = (story.sources ?? []).map((s: any) => s?.name ?? '');
      const articleCount: number = (story as any)._articleCount ?? names.length ?? 1;
      const isRail = Boolean((story as any)._isRail);
      const categoryBonus: number = (story as any)._categoryBonus ?? 0;
      const interestBonus: number = (story as any)._interestBonus ?? 0;

      const hoursOld = Math.max(0, (Date.now() - new Date(story.publishedAt ?? 0).getTime()) / 3_600_000);

      // Same importance x decay as the other tabs; wide stories decay slower.
      const freshnessMult = importanceDecay(storyBreadth(names.length, articleCount, isRail), hoursOld);
      const importance = importanceDecayScore(names, articleCount, hoursOld, isRail) * 3;

      const affinityScore = (personalScore + sourceScore) * 0.5
        + categoryBonus
        + interestBonus;

      // Exploration: a small stochastic nudge + a novelty bonus for stories
      // whose keywords we have NO affinity for yet — keeps For You from
      // tunnelling into the same few topics and surfaces fresh discovery.
      const novelty = personalScore === 0 ? 4 : 0;
      const exploration = Math.random() * 4 + novelty;

      // Entity boost decays with age — a flat boost let 9-day-old articles
      // about followed entities outrank fresh news (zombie articles).
      const entityBoost = entityBoostScore(story.headline ?? '', (story as any).aiSummary ?? story.summary ?? '') * freshnessMult;

      const finalScore = affinityScore * freshnessMult
        + importance
        + interestBonus * 0.4
        + exploration
        + entityBoost;
      return { ...story, _score: finalScore } as any;
    })
    .sort((a: any, b: any) => b._score - a._score);
}

// Standard ranking — used for all topic tabs. Importance x decay (same as
// the native app and server): wide, well-sourced stories hold their place for
// days; one-outlet items fade within hours. Callers pass distinct publishers
// as `sources`, the newest report's time, `_articleCount` and `_isRail`.
export function rankStoriesStandard(stories: Story[]): Story[] {
  return stories
    .map(story => {
      const names: string[] = (story.sources ?? []).map((s: any) => s?.name ?? '');
      const articleCount: number = (story as any)._articleCount ?? names.length ?? 1;
      const isRail = Boolean((story as any)._isRail);
      const hoursOld = Math.max(0, (Date.now() - new Date(story.publishedAt ?? 0).getTime()) / 3_600_000);
      const base = importanceDecayScore(names, articleCount, hoursOld, isRail);
      const decay = importanceDecay(storyBreadth(names.length, articleCount, isRail), hoursOld);
      const entityBoost = entityBoostScore(story.headline ?? '', (story as any).aiSummary ?? story.summary ?? '') * decay * 0.25;
      return { ...story, _score: base + entityBoost } as any;
    })
    .sort((a: any, b: any) => b._score - a._score);
}
