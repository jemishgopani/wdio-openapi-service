import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

interface ICoverageData {
  summary: {
    totalEndpoints: number;
    testedEndpoints: number;
    untestedEndpoints: number;
    coveragePercentage: number;
  };
  methodCoverage: Record<string, { total: number; tested: number; percentage: number }>;
  serverErrorStats: {
    totalServerErrors: number;
    statusCodeCounts: Record<string, number>;
    errorsByEndpoint: Array<{ endpoint: string; count: number }>;
  };
  endpoints: {
    tested: string[];
    untested: string[];
  };
  extraEndpoints: string[];
  serverErrors: Record<
    string,
    { count: number; statusCodes: Record<string, number>; lastError?: string }
  >;
  timestamp: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getMethodBadgeColor(method: string): string {
  const colors: Record<string, string> = {
    GET: '#61affe',
    POST: '#49cc90',
    PUT: '#fca130',
    PATCH: '#50e3c2',
    DELETE: '#f93e3e',
    OPTIONS: '#0d5aa7',
    HEAD: '#9012fe',
  };
  return colors[method] || '#999';
}

function getCoverageColor(pct: number): string {
  if (pct >= 80) {
    return '#49cc90';
  }
  if (pct >= 50) {
    return '#fca130';
  }
  return '#f93e3e';
}

function extractResource(endpoint: string): string {
  const path = endpoint.split(' ').slice(1).join(' ');
  const segments = path
    .replace(/^\/api\/v[0-9]+\//, '')
    .split('/')
    .filter(Boolean);
  let resource = segments[0] || 'root';
  if (resource === 'programs' && segments.length > 2) {
    const subIdx = segments.findIndex((s, i) => i > 0 && !s.startsWith('{'));
    if (subIdx > 0) {
      resource = `programs / ${segments[subIdx]}`;
    }
  }
  return resource;
}

function extractMethod(endpoint: string): string {
  return endpoint.split(' ')[0];
}

function groupEndpointsByResource(endpoints: string[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const ep of endpoints) {
    const resource = extractResource(ep);
    if (!groups[resource]) {
      groups[resource] = [];
    }
    groups[resource].push(ep);
  }
  return groups;
}

function getPathDepth(endpoint: string): number {
  const path = endpoint.split(' ').slice(1).join(' ');
  return path.split('/').filter(Boolean).length;
}

function isMutating(method: string): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
}

// ─── Analysis functions ───────────────────────────────────────────────────────

interface IResourceCoverage {
  name: string;
  total: number;
  tested: number;
  percentage: number;
  methods: Record<string, { tested: boolean }>;
  missingMethods: string[];
}

function buildResourceCoverage(tested: string[], untested: string[]): IResourceCoverage[] {
  const all = [
    ...tested.map((e) => ({ ep: e, isTested: true })),
    ...untested.map((e) => ({ ep: e, isTested: false })),
  ];
  const map = new Map<string, { total: number; tested: number; methods: Map<string, boolean> }>();

  for (const { ep, isTested } of all) {
    const resource = extractResource(ep);
    const method = extractMethod(ep);
    if (!map.has(resource)) {
      map.set(resource, { total: 0, tested: 0, methods: new Map() });
    }
    const r = map.get(resource) as { total: number; tested: number; methods: Map<string, boolean> };
    r.total++;
    if (isTested) {
      r.tested++;
    }
    // Mark method as tested if ANY endpoint for this resource+method is tested
    if (isTested || !r.methods.has(method)) {
      r.methods.set(method, r.methods.get(method) || isTested);
    }
  }

  return [...map.entries()]
    .map(([name, r]) => {
      const methods: Record<string, { tested: boolean }> = {};
      const missingMethods: string[] = [];
      for (const [m, t] of r.methods) {
        methods[m] = { tested: t };
        if (!t) {
          missingMethods.push(m);
        }
      }
      return {
        name,
        total: r.total,
        tested: r.tested,
        percentage: r.total > 0 ? Math.round((r.tested / r.total) * 100 * 100) / 100 : 0,
        methods,
        missingMethods,
      };
    })
    .sort((a, b) => b.total - a.total);
}

interface IRiskEndpoint {
  endpoint: string;
  reasons: string[];
  score: number; // higher = more risk
}

function buildRiskAnalysis(
  untested: string[],
  serverErrors: ICoverageData['serverErrors']
): IRiskEndpoint[] {
  const risks: IRiskEndpoint[] = [];

  for (const ep of untested) {
    const method = extractMethod(ep);
    const depth = getPathDepth(ep);
    const reasons: string[] = [];
    let score = 0;

    if (isMutating(method)) {
      reasons.push(`Untested ${method} (write operation)`);
      score += method === 'DELETE' ? 3 : 2;
    }
    if (depth >= 6) {
      reasons.push(`Deep nested path (${depth} segments)`);
      score += 1;
    }
    if (ep.includes('{') && ep.split('{').length > 3) {
      reasons.push('Multiple path parameters');
      score += 1;
    }

    if (score > 0) {
      risks.push({ endpoint: ep, reasons, score });
    }
  }

  // Add server-error endpoints as high risk
  for (const [ep, err] of Object.entries(serverErrors)) {
    const reasons = [
      `${err.count} server error(s) — ${Object.entries(err.statusCodes)
        .map(([c, n]) => `${c} (x${n})`)
        .join(', ')}`,
    ];
    risks.push({ endpoint: ep, reasons, score: 4 + err.count });
  }

  return risks.sort((a, b) => b.score - a.score);
}

interface ICoverageGap {
  resource: string;
  message: string;
}

function buildCoverageGaps(resourceCoverage: IResourceCoverage[]): ICoverageGap[] {
  const gaps: ICoverageGap[] = [];

  for (const r of resourceCoverage) {
    if (r.tested === 0) {
      gaps.push({ resource: r.name, message: `No tests at all (${r.total} endpoints)` });
      continue;
    }
    if (r.missingMethods.length > 0) {
      gaps.push({
        resource: r.name,
        message: `Missing ${r.missingMethods.join(', ')} coverage`,
      });
    }
  }
  return gaps;
}

interface IDepthBucket {
  label: string;
  total: number;
  tested: number;
  percentage: number;
}

function buildDepthAnalysis(tested: string[], untested: string[]): IDepthBucket[] {
  const buckets = new Map<string, { total: number; tested: number }>();
  const getLabel = (d: number): string => {
    if (d <= 3) {
      return '1-3 (shallow)';
    }
    if (d <= 5) {
      return '4-5 (medium)';
    }
    return '6+ (deep)';
  };

  for (const ep of tested) {
    const label = getLabel(getPathDepth(ep));
    if (!buckets.has(label)) {
      buckets.set(label, { total: 0, tested: 0 });
    }
    const b = buckets.get(label) as { total: number; tested: number };
    b.total++;
    b.tested++;
  }
  for (const ep of untested) {
    const label = getLabel(getPathDepth(ep));
    if (!buckets.has(label)) {
      buckets.set(label, { total: 0, tested: 0 });
    }
    (buckets.get(label) as { total: number; tested: number }).total++;
  }

  const order = ['1-3 (shallow)', '4-5 (medium)', '6+ (deep)'];
  return order
    .filter((l) => buckets.has(l))
    .map((label) => {
      const b = buckets.get(label) as { total: number; tested: number };
      return {
        label,
        ...b,
        percentage: b.total > 0 ? Math.round((b.tested / b.total) * 100 * 100) / 100 : 0,
      };
    });
}

// ─── HTML generation ──────────────────────────────────────────────────────────

export function generateHtmlReport(inputPath: string, outputPath: string): void {
  const raw = readFileSync(inputPath, 'utf-8');
  const data: ICoverageData = JSON.parse(raw);
  const {
    summary,
    methodCoverage,
    endpoints,
    extraEndpoints,
    serverErrors,
    serverErrorStats,
    timestamp,
  } = data;

  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter(
    (m) => methodCoverage[m] && methodCoverage[m].total > 0
  );

  const testedGrouped = groupEndpointsByResource(endpoints.tested.sort());
  const untestedGrouped = groupEndpointsByResource(endpoints.untested.sort());
  const allResources = [
    ...new Set([...Object.keys(testedGrouped), ...Object.keys(untestedGrouped)]),
  ].sort();

  const resourceCoverage = buildResourceCoverage(endpoints.tested, endpoints.untested);
  const riskEndpoints = buildRiskAnalysis(endpoints.untested, serverErrors);
  const coverageGaps = buildCoverageGaps(resourceCoverage);
  const depthAnalysis = buildDepthAnalysis(endpoints.tested, endpoints.untested);

  const coverageColor = getCoverageColor(summary.coveragePercentage);
  const ts = new Date(timestamp).toLocaleString('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const crudMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>OpenAPI Coverage Report</title>
<style>
  :root { --bg: #fafafa; --surface: #fff; --border: #e5e7eb; --text: #1f2937; --text-muted: #6b7280; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  .container { max-width: 1280px; margin: 0 auto; padding: 24px; }
  h1 { font-size: 24px; font-weight: 700; margin-bottom: 4px; }
  .timestamp { color: var(--text-muted); font-size: 13px; margin-bottom: 24px; }

  .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; margin-bottom: 32px; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 20px; }
  .card-label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 4px; }
  .card-value { font-size: 28px; font-weight: 700; }
  .card-sub { font-size: 12px; color: var(--text-muted); margin-top: 2px; }

  .progress-wrap { margin-bottom: 32px; }
  .progress-bar { height: 10px; background: #e5e7eb; border-radius: 5px; overflow: hidden; }
  .progress-fill { height: 100%; border-radius: 5px; }
  .progress-label { display: flex; justify-content: space-between; font-size: 13px; color: var(--text-muted); margin-top: 6px; }

  .methods { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 32px; }
  .method-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px; text-align: center; }
  .method-badge { display: inline-block; padding: 2px 10px; border-radius: 4px; color: #fff; font-size: 12px; font-weight: 700; letter-spacing: 0.03em; }
  .method-stat { font-size: 20px; font-weight: 700; margin-top: 6px; }
  .method-detail { font-size: 12px; color: var(--text-muted); }

  .section { margin-bottom: 32px; }
  .section-title { font-size: 16px; font-weight: 600; margin-bottom: 12px; display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
  .section-title .count { background: var(--border); border-radius: 10px; padding: 1px 8px; font-size: 12px; font-weight: 500; }
  .resource-group { margin-bottom: 16px; }
  .resource-name { font-size: 13px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; padding: 6px 0; border-bottom: 1px solid var(--border); margin-bottom: 4px; }
  .endpoint { display: flex; align-items: center; gap: 8px; padding: 5px 8px; font-size: 13px; font-family: 'SF Mono', SFMono-Regular, Consolas, monospace; border-radius: 4px; }
  .endpoint:hover { background: #f3f4f6; }
  .endpoint .method { min-width: 60px; text-align: center; }
  .tested-section .endpoint .path { color: #166534; }
  .untested-section .endpoint .path { color: #991b1b; }

  .tbl { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 8px; }
  .tbl th { text-align: left; padding: 8px 12px; background: #f9fafb; border-bottom: 2px solid var(--border); font-weight: 600; color: var(--text-muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  .tbl td { padding: 7px 12px; border-bottom: 1px solid var(--border); }
  .tbl tr:hover td { background: #f9fafb; }
  .tbl .resource-cell { font-weight: 600; }

  .error-table th { background: #fef2f2; color: #991b1b; border-bottom-color: #fecaca; }
  .error-table tr:hover td { background: #fef2f2; }
  .error-count { font-weight: 600; color: #dc2626; }

  .crud-dot { display: inline-block; width: 18px; height: 18px; border-radius: 4px; text-align: center; line-height: 18px; font-size: 9px; font-weight: 700; color: #fff; margin: 0 1px; }
  .crud-tested { opacity: 1; }
  .crud-untested { opacity: 0.2; }
  .crud-na { background: #e5e7eb; opacity: 0.3; }

  .risk-badge { display: inline-block; padding: 1px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; }
  .risk-critical { background: #fef2f2; color: #dc2626; }
  .risk-high { background: #fff7ed; color: #ea580c; }
  .risk-medium { background: #fffbeb; color: #d97706; }

  .gap-item { padding: 6px 12px; border-left: 3px solid #f59e0b; margin-bottom: 6px; background: #fffbeb; border-radius: 0 6px 6px 0; font-size: 13px; }
  .gap-resource { font-weight: 600; }

  .depth-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .depth-label { min-width: 110px; font-size: 13px; font-weight: 500; }
  .depth-track { flex: 1; height: 20px; background: #e5e7eb; border-radius: 4px; overflow: hidden; position: relative; }
  .depth-fill { height: 100%; border-radius: 4px; display: flex; align-items: center; justify-content: flex-end; padding-right: 6px; font-size: 11px; font-weight: 600; color: #fff; min-width: fit-content; }
  .depth-stat { min-width: 80px; text-align: right; font-size: 12px; color: var(--text-muted); }

  .extra-ep { padding: 5px 8px; font-size: 13px; font-family: 'SF Mono', SFMono-Regular, Consolas, monospace; color: #7c3aed; border-radius: 4px; }
  .extra-ep:hover { background: #f5f3ff; }

  .collapse-icon { transition: transform 0.2s; font-size: 14px; }
  .collapsed .collapse-icon { transform: rotate(-90deg); }
  .collapsed + .collapsible-content { display: none; }

  .footer { text-align: center; color: var(--text-muted); font-size: 12px; padding: 24px 0; border-top: 1px solid var(--border); margin-top: 24px; }

  @media (max-width: 768px) {
    .summary { grid-template-columns: repeat(2, 1fr); }
    .methods { grid-template-columns: repeat(3, 1fr); }
  }
</style>
</head>
<body>
<div class="container">
  <h1>OpenAPI Coverage Report</h1>
  <div class="timestamp">Generated ${ts}</div>

  <!-- ── Summary Cards ─────────────────────────────────────────────── -->
  <div class="summary">
    <div class="card">
      <div class="card-label">Coverage</div>
      <div class="card-value" style="color:${coverageColor}">${summary.coveragePercentage}%</div>
      <div class="card-sub">${summary.testedEndpoints} of ${summary.totalEndpoints} endpoints</div>
    </div>
    <div class="card">
      <div class="card-label">Tested</div>
      <div class="card-value" style="color:#49cc90">${summary.testedEndpoints}</div>
    </div>
    <div class="card">
      <div class="card-label">Untested</div>
      <div class="card-value" style="color:#f93e3e">${summary.untestedEndpoints}</div>
    </div>
    <div class="card">
      <div class="card-label">Server Errors</div>
      <div class="card-value" style="color:${serverErrorStats.totalServerErrors > 0 ? '#dc2626' : '#49cc90'}">${serverErrorStats.totalServerErrors}</div>
    </div>
    <div class="card">
      <div class="card-label">Resources</div>
      <div class="card-value">${allResources.length}</div>
      <div class="card-sub">${resourceCoverage.filter((r) => r.tested > 0).length} with tests</div>
    </div>
    <div class="card">
      <div class="card-label">High Risk</div>
      <div class="card-value" style="color:${riskEndpoints.filter((r) => r.score >= 3).length > 0 ? '#ea580c' : '#49cc90'}">${riskEndpoints.filter((r) => r.score >= 3).length}</div>
      <div class="card-sub">untested write ops + errors</div>
    </div>
  </div>

  <!-- ── Progress Bar ──────────────────────────────────────────────── -->
  <div class="progress-wrap">
    <div class="progress-bar"><div class="progress-fill" style="width:${summary.coveragePercentage}%;background:${coverageColor}"></div></div>
    <div class="progress-label"><span>${summary.testedEndpoints} tested</span><span>${summary.untestedEndpoints} untested</span></div>
  </div>

  <!-- ── Method Coverage ───────────────────────────────────────────── -->
  <div class="methods">
    ${methods
      .map(
        (m) => `
    <div class="method-card">
      <span class="method-badge" style="background:${getMethodBadgeColor(m)}">${m}</span>
      <div class="method-stat">${methodCoverage[m].percentage}%</div>
      <div class="method-detail">${methodCoverage[m].tested} / ${methodCoverage[m].total}</div>
    </div>`
      )
      .join('')}
  </div>

  <!-- ── Resource Coverage + CRUD Matrix ───────────────────────────── -->
  <div class="section">
    <div class="section-title" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Resource Coverage <span class="count">${resourceCoverage.length} resources</span>
    </div>
    <div class="collapsible-content">
      <table class="tbl">
        <thead><tr>
          <th>Resource</th><th>Coverage</th><th>Tested</th><th>Total</th>
          ${crudMethods.map((m) => `<th style="text-align:center">${m}</th>`).join('')}
        </tr></thead>
        <tbody>
          ${resourceCoverage
            .map(
              (r) => `<tr>
            <td class="resource-cell">${r.name}</td>
            <td><span style="color:${getCoverageColor(r.percentage)};font-weight:600">${r.percentage}%</span></td>
            <td>${r.tested}</td>
            <td>${r.total}</td>
            ${crudMethods
              .map((m) => {
                if (!r.methods[m]) {
                  return `<td style="text-align:center"><span class="crud-dot crud-na">&ndash;</span></td>`;
                }
                const tested = r.methods[m].tested;
                return `<td style="text-align:center"><span class="crud-dot ${tested ? 'crud-tested' : 'crud-untested'}" style="background:${getMethodBadgeColor(m)}">${m[0]}</span></td>`;
              })
              .join('')}
          </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  </div>

  <!-- ── Coverage Gaps ─────────────────────────────────────────────── -->
  ${
    coverageGaps.length > 0
      ? `
  <div class="section">
    <div class="section-title" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Coverage Gaps <span class="count">${coverageGaps.length}</span>
    </div>
    <div class="collapsible-content">
      ${coverageGaps.map((g) => `<div class="gap-item"><span class="gap-resource">${g.resource}:</span> ${g.message}</div>`).join('')}
    </div>
  </div>`
      : ''
  }

  <!-- ── Risk Analysis ─────────────────────────────────────────────── -->
  ${
    riskEndpoints.length > 0
      ? `
  <div class="section">
    <div class="section-title" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Risk Analysis <span class="count">${riskEndpoints.length} endpoints</span>
    </div>
    <div class="collapsible-content">
      <table class="tbl">
        <thead><tr><th>Risk</th><th>Endpoint</th><th>Reasons</th></tr></thead>
        <tbody>
          ${riskEndpoints
            .slice(0, 50)
            .map((r) => {
              const badge = r.score >= 4 ? 'critical' : r.score >= 3 ? 'high' : 'medium';
              const label = r.score >= 4 ? 'Critical' : r.score >= 3 ? 'High' : 'Medium';
              return `<tr>
              <td><span class="risk-badge risk-${badge}">${label}</span></td>
              <td><code>${r.endpoint}</code></td>
              <td>${r.reasons.join('; ')}</td>
            </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  </div>`
      : ''
  }

  <!-- ── Path Depth Analysis ───────────────────────────────────────── -->
  <div class="section">
    <div class="section-title" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Coverage by Path Depth
    </div>
    <div class="collapsible-content" style="padding: 8px 0;">
      ${depthAnalysis
        .map(
          (d) => `
      <div class="depth-bar">
        <span class="depth-label">${d.label}</span>
        <div class="depth-track">
          <div class="depth-fill" style="width:${Math.max(d.percentage, 3)}%;background:${getCoverageColor(d.percentage)}">${d.percentage}%</div>
        </div>
        <span class="depth-stat">${d.tested} / ${d.total}</span>
      </div>`
        )
        .join('')}
    </div>
  </div>

  <!-- ── Server Errors ─────────────────────────────────────────────── -->
  ${
    serverErrorStats.totalServerErrors > 0
      ? `
  <div class="section">
    <div class="section-title" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Server Errors <span class="count">${serverErrorStats.totalServerErrors}</span>
    </div>
    <div class="collapsible-content">
      <table class="tbl error-table">
        <thead><tr><th>Endpoint</th><th>Count</th><th>Status Codes</th></tr></thead>
        <tbody>
          ${Object.entries(serverErrors)
            .sort(([, a], [, b]) => b.count - a.count)
            .map(
              ([ep, err]) =>
                `<tr><td><code>${ep}</code></td><td class="error-count">${err.count}</td><td>${Object.entries(
                  err.statusCodes
                )
                  .map(([c, n]) => `${c} (x${n})`)
                  .join(', ')}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  </div>`
      : ''
  }

  <!-- ── Extra Endpoints ───────────────────────────────────────────── -->
  ${
    extraEndpoints.length > 0
      ? `
  <div class="section">
    <div class="section-title collapsed" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Extra Endpoints (not in spec) <span class="count">${extraEndpoints.length}</span>
    </div>
    <div class="collapsible-content">
      ${extraEndpoints
        .sort()
        .map((ep) => `<div class="extra-ep">${ep}</div>`)
        .join('')}
    </div>
  </div>`
      : ''
  }

  <!-- ── Tested Endpoints ──────────────────────────────────────────── -->
  <div class="section tested-section">
    <div class="section-title" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Tested Endpoints <span class="count">${endpoints.tested.length}</span>
    </div>
    <div class="collapsible-content">
      ${allResources
        .filter((r) => testedGrouped[r])
        .map(
          (r) => `
      <div class="resource-group">
        <div class="resource-name">${r}</div>
        ${testedGrouped[r]
          .map((ep) => {
            const [method, ...rest] = ep.split(' ');
            return `<div class="endpoint"><span class="method"><span class="method-badge" style="background:${getMethodBadgeColor(method)}">${method}</span></span><span class="path">${rest.join(' ')}</span></div>`;
          })
          .join('')}
      </div>`
        )
        .join('')}
    </div>
  </div>

  <!-- ── Untested Endpoints ────────────────────────────────────────── -->
  <div class="section untested-section">
    <div class="section-title collapsed" onclick="this.classList.toggle('collapsed')">
      <span class="collapse-icon">&#9660;</span> Untested Endpoints <span class="count">${endpoints.untested.length}</span>
    </div>
    <div class="collapsible-content">
      ${allResources
        .filter((r) => untestedGrouped[r])
        .map(
          (r) => `
      <div class="resource-group">
        <div class="resource-name">${r}</div>
        ${untestedGrouped[r]
          .map((ep) => {
            const [method, ...rest] = ep.split(' ');
            return `<div class="endpoint"><span class="method"><span class="method-badge" style="background:${getMethodBadgeColor(method)}">${method}</span></span><span class="path">${rest.join(' ')}</span></div>`;
          })
          .join('')}
      </div>`
        )
        .join('')}
    </div>
  </div>

  <div class="footer">OpenAPI Coverage Report &middot; wdio-openapi-service</div>
</div>
<script>
document.querySelectorAll('.section-title').forEach(el => { el.style.cursor = 'pointer'; });
</script>
</body>
</html>`;

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, html, 'utf-8');
}
