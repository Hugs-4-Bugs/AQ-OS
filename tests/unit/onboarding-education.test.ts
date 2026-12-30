// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Onboarding Education Registry (NEW-09)
// ═══════════════════════════════════════════════════════════════════
// Covers: registry integrity (unique ids, all 7 topics covered,
// non-empty real content), summaries vs full articles.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import {
  EDUCATION_ARTICLES,
  EDUCATION_ARTICLE_IDS,
  EDUCATION_TOPICS,
  getEducationArticle,
  getEducationArticleSummaries,
} from '@/lib/onboarding/education';

describe('education registry integrity', () => {
  it('contains exactly 7 articles', () => {
    expect(EDUCATION_ARTICLES).toHaveLength(7);
  });

  it('has unique article ids', () => {
    expect(new Set(EDUCATION_ARTICLE_IDS).size).toBe(EDUCATION_ARTICLE_IDS.length);
  });

  it('covers all 7 required topics exactly once', () => {
    const allTopics = EDUCATION_ARTICLES.flatMap((a) => a.topics);
    for (const topic of EDUCATION_TOPICS) {
      const count = allTopics.filter((t) => t === topic).length;
      expect(count, `topic ${topic} should be covered exactly once`).toBe(1);
    }
  });

  it('defines the 7 canonical topics', () => {
    expect(EDUCATION_TOPICS).toEqual([
      '12-stage-workflow',
      'ai-vs-user-actions',
      'autopilot',
      'public-data-grounding',
      'channel-limits',
      'external-tool-dependencies',
      'plans-and-credits',
    ]);
  });

  it('every article has non-empty title, category and summary', () => {
    for (const article of EDUCATION_ARTICLES) {
      expect(article.title.trim().length).toBeGreaterThan(0);
      expect(article.category.trim().length).toBeGreaterThan(0);
      expect(article.summary.trim().length).toBeGreaterThan(20);
    }
  });

  it('every article body is real content: 2+ paragraphs, substantial length', () => {
    for (const article of EDUCATION_ARTICLES) {
      expect(article.body.length).toBeGreaterThan(600);
      const paragraphs = article.body.split(/\n\n+/).filter((p) => p.trim().length > 0);
      expect(paragraphs.length).toBeGreaterThanOrEqual(2);
      expect(paragraphs.length).toBeLessThanOrEqual(5);
    }
  });

  it('each article declares exactly one topic from the canonical list', () => {
    for (const article of EDUCATION_ARTICLES) {
      expect(article.topics).toHaveLength(1);
      expect(EDUCATION_TOPICS).toContain(article.topics[0]);
    }
  });

  it('the 12-stage article names all the guide stages', () => {
    const workflowArticle = getEducationArticle('the-12-stage-acquisition-workflow');
    expect(workflowArticle).toBeDefined();
    const body = workflowArticle!.body;
    for (const phrase of [
      'connect an account',
      'discover leads',
      'review the research',
      'find the gaps',
      'opportunity report',
      'score',
      'personalize outreach',
      'review the draft',
      'send',
      'reply',
      'meeting',
      'pipeline',
    ]) {
      expect(body.toLowerCase()).toContain(phrase.toLowerCase());
    }
  });

  it('the channel-limits article states the draft-only social boundary honestly', () => {
    const article = getEducationArticle('channel-limits-and-why')!;
    expect(article.body).toContain('draft-only');
    expect(article.body.toLowerCase()).toContain('never posts');
  });

  it('the plans article explains the credit vs provider-spend separation', () => {
    const article = getEducationArticle('plans-credits-and-provider-cost')!;
    expect(article.body.toLowerCase()).toContain('provider');
    expect(article.body).toContain('no automatic top-ups');
  });
});

describe('education summaries vs full articles', () => {
  it('summaries exclude bodies but keep id/title/category/summary/topics', () => {
    const summaries = getEducationArticleSummaries();
    expect(summaries).toHaveLength(7);
    for (const s of summaries) {
      expect(s).not.toHaveProperty('body');
      expect(s.title).toBeTruthy();
      expect(s.summary).toBeTruthy();
      expect(s.topics).toHaveLength(1);
    }
  });

  it('summaries match the registry entries field-for-field', () => {
    const summaries = getEducationArticleSummaries();
    EDUCATION_ARTICLES.forEach((article, i) => {
      expect(summaries[i].id).toBe(article.id);
      expect(summaries[i].summary).toBe(article.summary);
    });
  });

  it('getEducationArticle returns the full article with body', () => {
    const first = EDUCATION_ARTICLES[0];
    const article = getEducationArticle(first.id);
    expect(article).toBeDefined();
    expect(article!.body).toBe(first.body);
  });

  it('getEducationArticle returns undefined for unknown ids', () => {
    expect(getEducationArticle('does-not-exist')).toBeUndefined();
  });

  it('every registry id is resolvable through getEducationArticle', () => {
    for (const id of EDUCATION_ARTICLE_IDS) {
      expect(getEducationArticle(id)).toBeDefined();
    }
  });
});
