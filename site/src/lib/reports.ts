import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';

export interface ReportSection {
  id: string;
  title: string;
  level: number;
  body: string;
}

export interface ReportMeta {
  slug: string;
  repo: string;
  repoOwner: string;
  repoName: string;
  stage: string;
  kind: string;
  date: string;
  industry: string;
  tech_stack: string[];
  license: string;
  stars: number;
  score_popularity: number;
  score_tellability: number;
  score_differentiation: number;
  score_weighted: number;
  competitors: string[];
  key_findings: string[];
  verdict: string;
  reportPath: string;
  reportContent: string;
  sections: ReportSection[];
}

const CONTENT_LIBRARY = path.resolve(process.cwd(), '..', 'content-library');

export function loadAllReports(): ReportMeta[] {
  const reports: ReportMeta[] = [];
  if (!fs.existsSync(CONTENT_LIBRARY)) return reports;

  const dirs = fs.readdirSync(CONTENT_LIBRARY).filter(
    (d) => d.startsWith('repo-') && fs.statSync(path.join(CONTENT_LIBRARY, d)).isDirectory()
  );

  for (const dir of dirs) {
    const reportPath = path.join(CONTENT_LIBRARY, dir, '03-analysis', 'report.md');
    if (!fs.existsSync(reportPath)) continue;

    const raw = fs.readFileSync(reportPath, 'utf-8');
    const { data, content } = matter(raw);

    const repoFull = data.repo || dir.replace(/^repo-/, '');
    const repoParts = repoFull.split('/');
    const repoName = repoParts.length >= 2 ? repoParts[repoParts.length - 1] : repoFull;
    const repoOwner = repoParts.length >= 2 ? repoParts[0] : '';

    reports.push({
      slug: repoName,
      repo: repoFull,
      repoOwner,
      repoName,
      stage: data.stage || 'unknown',
      kind: data.kind || 'draft',
      date: data.date || '',
      industry: data.industry || '未分类',
      tech_stack: data.tech_stack || [],
      license: data.license || '',
      stars: data.stars || 0,
      score_popularity: data.score_popularity || 0,
      score_tellability: data.score_tellability || 0,
      score_differentiation: data.score_differentiation || 0,
      score_weighted: data.score_weighted || 0,
      competitors: data.competitors || [],
      key_findings: data.key_findings || [],
      verdict: data.verdict || '',
      reportPath: `../content-library/${dir}/03-analysis/report.md`,
      reportContent: content,
      sections: parseSections(content),
    });
  }

  return reports.sort((a, b) => b.score_weighted - a.score_weighted);
}

export function loadReportBySlug(slug: string): ReportMeta | null {
  const all = loadAllReports();
  return all.find((r) => r.slug === slug) || null;
}

export function getIndustries(reports: ReportMeta[]): string[] {
  return [...new Set(reports.map((r) => r.industry))];
}

const SECTION_TITLES_TO_SKIP = new Set([
  '五、B 站内容竞品分析',
  '六、建议叙事主线（供 R4 参考）',
  '八、必讲要点覆盖清单',
]);

function parseSections(content: string): ReportSection[] {
  const lines = content.split('\n');
  const sections: ReportSection[] = [];
  let currentTitle = '';
  let currentId = '';
  let currentLevel = 0;
  let currentBody: string[] = [];
  let started = false;

  for (const line of lines) {
    const h2Match = line.match(/^## (.+)$/);
    if (h2Match) {
      if (started && currentTitle && !SECTION_TITLES_TO_SKIP.has(currentTitle)) {
        sections.push({
          id: currentId,
          title: currentTitle,
          level: currentLevel,
          body: currentBody.join('\n').trim(),
        });
      }
      currentTitle = h2Match[1].trim();
      currentId = currentTitle.replace(/[^\w\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
      currentLevel = 2;
      currentBody = [];
      started = true;
      continue;
    }
    if (started) {
      currentBody.push(line);
    }
  }

  if (started && currentTitle && !SECTION_TITLES_TO_SKIP.has(currentTitle)) {
    sections.push({
      id: currentId,
      title: currentTitle,
      level: currentLevel,
      body: currentBody.join('\n').trim(),
    });
  }

  return sections;
}
