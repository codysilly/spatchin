'use strict';
const { readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const vm = require('node:vm');

const hash = value => createHash('sha256').update(value).digest('hex');
const validId = /^(?:0[1-9]|[12][0-9]|3[0-6])[LRC]?$/;
const directionWords = {
  arr: /\b(?:LANDING|LNDG|LDG|ARVNG|ARRIVING|ARR(?:IVALS?)?\s+(?:ACFT\s+)?(?:EXP|EXPECT|XPECT|EXPC)|(?:ILS|VISUAL|VIS|RNAV|LOC|VOR|GPS|RNP)\b.*\b(?:APCHS?|APPCHS?|APRS?|APPROACH(?:ES)?|IN USE)|APCHS?\s+IN\s+USE)\b/,
  dep: /\b(?:DEPG|DEPTG|DEPARTING|DEPS?\s+(?:EXP|EXPECT|XPECT|EXPC|IN USE)|DEPARTURES?\s+(?:EXPECT|IN USE))\b/
};
const excluded = /\b(?:NO|NOT|UNAVAILABLE|UNUSABLE|CLOSED|CLSD|OTS|IF|UNLESS|EXCEPT|ONLY|CAUTION|RESTRICTED|MAY|JETS|PROPS?|LAHSO|INTERSECTION|TODA|FREQ|CONDITION CODES|ASSIGN|ASSIGNED|ADVISE)\b|U\/S/;
const markerId = /\b(?:RWYS?|RYS?|RUNWAYS?)\s*,?\s*(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?(?![A-Z0-9.])/;
const simpleList = /^(LANDING|LNDG|LDG|ARVNG|ARRIVING|DEPG|DEPTG|DEPARTING|DEP)\s+(?:RWYS?|RYS?|RUNWAYS?)\s*,?\s*((?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?(?:(?:\s*,\s*(?:AND\s+|OR\s+)?|\s+AND\s+|\s+OR\s+|\s*&\s*|\s+)(?:(?:RWYS?|RYS?|RUNWAYS?)\s*,?\s*)?(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?)*)$/;

function loadParser(source) {
  // Use the same source boundary as the existing ATIS reader regression tests.
  const start = source.indexOf('function advertised(text,kind,qualified=false){');
  const end = source.indexOf('\nconst ATIS_STALE_MS=', start);
  if (start < 0 || end <= start) throw new Error('Production parser boundary changed');
  const context = vm.createContext({});
  new vm.Script(source.slice(start, end), { filename: 'production-advertised.js' })
    .runInContext(context, { timeout: 1000 });
  const call = new vm.Script('advertised(input, direction, qualified)');
  return (input, direction, qualified = false) => {
    Object.assign(context, { input, direction, qualified });
    const values = Array.from(call.runInContext(context, { timeout: 1000 }));
    if (!values.every(id => typeof id === 'string' && validId.test(id))) {
      throw new Error('Invalid production runway identifier');
    }
    return values;
  };
}

function inspectReport(text, type, parse) {
  const directions = type === 'combined' ? ['arr', 'dep'] : [type];
  const actual = Object.fromEntries(directions.map(dir => [dir, parse(text, dir)]));
  if (directions.includes('dep')) actual.qualifiedDep = parse(text, 'dep', true);
  const normalized = text.toUpperCase().replace(/\s+/g, ' ').trim();
  const notice = normalized.search(/(?:^|[.!?;]\s*)(?:NOTAMS?|NOTICES?\s+TO\s+AIR\s*MEN)\b/);
  const clauses = (notice < 0 ? normalized : normalized.slice(0, notice))
    .split(/[.!?;](?:\s+|$)/).map(value => value.trim()).filter(Boolean);
  const candidates = [];
  for (const clause of clauses) {
    if (clause.length > 400 || excluded.test(clause)) continue;
    for (const direction of directions) {
      // Independent narrow reference for a complete explicit directional list.
      // Never scan arbitrary runway numbers or infer reciprocal/parallel ends.
      const simple = simpleList.exec(clause);
      const matchesDirection = simple && (/^(?:DEP|DEPG|DEPTG|DEPARTING)$/.test(simple[1]) ? 'dep' : 'arr') === direction;
      const expected = matchesDirection ? [...simple[2].matchAll(/(?:3[0-6]|[12][0-9]|0?[1-9])[LRC]?/g)]
        .map(match => match[0].padStart(/[LRC]$/.test(match[0]) ? 3 : 2, '0')) : [];
      const clauseActual = parse(clause, direction);
      const missing = expected.filter(id => !actual[direction].includes(id));
      const extra = expected.length ? clauseActual.filter(id => !expected.includes(id)) : [];
      const suspected = !clauseActual.length && directionWords[direction].test(clause) && markerId.test(clause);
      if (missing.length || extra.length || suspected) {
        candidates.push({ direction, clause, actual: actual[direction], clauseActual,
          reason: missing.length || extra.length ? 'explicit-list-disagreement' : 'unparsed-directional-clause',
          missing: [...new Set(missing)], extra: [...new Set(extra)] });
      }
    }
  }
  return { actual, candidates };
}

function audit(snapshots, parse) {
  const seen = new Map(), findings = new Map(), coverage = [];
  for (const { revision, snapshot } of snapshots) {
    if (!snapshot || !Number.isFinite(Date.parse(snapshot.retrieved_utc)) ||
        !Array.isArray(snapshot.configured_airports) || !snapshot.configured_airports.length ||
        new Set(snapshot.configured_airports).size !== snapshot.configured_airports.length ||
        !snapshot.airports || typeof snapshot.airports !== 'object' || Array.isArray(snapshot.airports)) {
      throw new Error('Invalid snapshot schema at ' + revision);
    }
    const counts = { revision, retrievedUtc: snapshot.retrieved_utc, configured: snapshot.configured_airports.length,
      airports: Object.keys(snapshot.airports).length, missingConfigured: 0, reports: 0, currentAtSnapshot: 0,
      staleOrUnknown: 0, outsideConfigured: 0, candidates: 0 };
    for (const station of snapshot.configured_airports) {
      if (!snapshot.airports[station]?.length) counts.missingConfigured++;
    }
    for (const [airport, reports] of Object.entries(snapshot.airports)) {
      if (!Array.isArray(reports)) throw new Error('Invalid report list at ' + revision);
      for (const report of reports) {
        if (!report || !['arr', 'dep', 'combined'].includes(report.type) || typeof report.datis !== 'string' || !report.datis.trim()) {
          throw new Error('Invalid report at ' + revision + ' ' + airport);
        }
        counts.reports++;
        const configured = snapshot.configured_airports.includes(airport);
        const age = Date.parse(snapshot.retrieved_utc) - Date.parse(report.updatedAt);
        const timestampValid = typeof report.updatedAt === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/.test(report.updatedAt);
        const current = configured && timestampValid && Number.isFinite(age) && age >= -300000 && age <= 2700000;
        if (!configured) counts.outsideConfigured++;
        if (current) counts.currentAtSnapshot++; else counts.staleOrUnknown++;
        const key = hash(JSON.stringify([airport, report.type, report.datis]));
        let result = seen.get(key);
        if (!result) {
          result = inspectReport(report.datis, report.type, parse);
          seen.set(key, result);
        }
        for (const candidate of result.candidates) {
          counts.candidates++;
          const fingerprint = hash(JSON.stringify([airport, report.type, candidate.direction, candidate.clause]));
          let finding = findings.get(fingerprint);
          if (!finding) {
            finding = { fingerprint, airport, type: report.type, ...candidate,
              firstRevision: revision, lastRevision: revision, occurrences: 0, currentOccurrences: 0 };
            findings.set(fingerprint, finding);
          }
          finding.lastRevision = revision;
          finding.occurrences++;
          if (current) finding.currentOccurrences++;
        }
      }
    }
    coverage.push(counts);
  }
  return { coverage, uniqueReports: seen.size, candidates: [...findings.values()] };
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000 }).trim();
}

function main() {
  const head = git('rev-parse', 'HEAD');
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('Full history required');
  const endUtc = new Date().toISOString();
  const startUtc = new Date(Date.parse(endUtc) - 24 * 60 * 60 * 1000).toISOString();
  const revisions = git('log', '--first-parent', '--since-as-filter=' + startUtc, '--format=%H', 'HEAD', '--', 'data/atis.json')
    .split('\n').filter(Boolean).reverse();
  const baseline = git('log', '--first-parent', '--until=' + startUtc, '-1', '--format=%H', 'HEAD', '--', 'data/atis.json');
  if (baseline) revisions.unshift(baseline);
  if (!revisions.length || revisions.length > 180 || !baseline) throw new Error('Snapshot history missing or exceeds 180-revision limit');
  const snapshots = revisions.map(revision => ({ revision, snapshot: JSON.parse(git('show', revision + ':data/atis.json')) }));
  const result = audit(snapshots, loadParser(readFileSync('app.js', 'utf8')));
  const report = { schema: 1, head, windowStartUtc: startUtc, windowEndUtc: endUtc,
    scope: 'Local first-parent snapshot commits in rolling 24 hours plus baseline; not an independent completeness or freshness guarantee.',
    candidateStatus: 'Review candidates only; no operational runway conclusions.', ...result };
  writeFileSync(process.argv[2] || 'atis-watchdog-report.json', JSON.stringify(report, null, 2) + '\n');
  console.log('ATIS audit:', revisions.length, 'snapshots;', result.uniqueReports, 'unique reports;', result.candidates.length, 'review candidates.');
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = require('node:fs');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      '## ATIS offline surveillance\n\n' + 'Parser revision: ' + head + '\n\n' +
      'Window: ' + startUtc + ' to ' + endUtc + '\n\n' +
      'Snapshots: ' + revisions.length + ' | Unique reports: ' + result.uniqueReports +
      ' | Review candidates: ' + result.candidates.length + '\n\n' +
      'See JSON artifact for coverage, candidate fingerprints and source revisions. No provider requests. Candidates are not confirmed defects. Earlier history is outside this window.\n');
  }
}
if (require.main === module) main();
module.exports = { loadParser, inspectReport, audit };
