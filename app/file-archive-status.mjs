const minutes = 60_000;

export const archiveCoverageCategories = [
  ['covered', 'Covered'],
  ['changed', 'New or changed'],
  ['removed', 'Removed from source'],
];

const projectKey = name => (name || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function archiveExperimentProjects(primary, backup, search = '') {
  const groups = new Map();
  for (const [role, catalog] of [['primary', primary], ['backup', backup]]) {
    for (const [project, name, title, count] of catalog?.entries || []) {
      if (!groups.has(project)) groups.set(project, new Map());
      const experiments = groups.get(project);
      if (!experiments.has(name)) experiments.set(name, { name, title, primary: null, backup: null });
      const experiment = experiments.get(name);
      experiment.title ||= title;
      experiment[role] = count;
    }
  }
  const words = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return [...groups].map(([project, rows]) => {
    const experiments = [...rows.values()].filter(({ name, title }) => {
      const searchable = `${project} ${name} ${title}`.toLowerCase();
      return words.every(word => searchable.includes(word));
    });
    experiments.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    return { project, experiments };
  }).filter(group => group.experiments.length).sort((a, b) => {
    if (a.project === 'Others') return 1;
    if (b.project === 'Others') return -1;
    return a.project.localeCompare(b.project);
  });
}

function projectLookup(projects) {
  const aliases = new Map();
  for (const project of projects) {
    if (project.slug === 'inbox') continue;
    for (const name of [project.slug, project.title, project.entryPrefix]) {
      const key = projectKey(name);
      if (key) aliases.set(key, aliases.has(key) && aliases.get(key) !== project ? null : project);
    }
  }
  return name => aliases.get(projectKey(name)) ?? null;
}

export function archiveProjectCoverage(comparison, projects) {
  const lookup = projectLookup(projects);
  const groups = new Map();
  for (const [kind] of archiveCoverageCategories) {
    for (const name of comparison?.[kind] || []) {
      const project = lookup(name.split('/', 1)[0]);
      const key = project?.slug ?? null;
      if (!groups.has(key)) groups.set(key, { project, artifacts: { covered: [], changed: [], removed: [] } });
      groups.get(key).artifacts[kind].push(name);
    }
  }
  const named = [...groups.values()].filter(group => group.project);
  named.sort((a, b) => a.project.title.localeCompare(b.project.title));
  if (groups.has(null)) named.push(groups.get(null));
  return named;
}

// Catalog entries and snapshot bundles have different units. Join by notebook
// project only, preserving each real directory for path copying and disambiguation.
export function archiveProjectRows(primary, backup, comparison, projects) {
  const lookup = projectLookup(projects);
  const rows = new Map(archiveProjectCoverage(comparison, projects).map(group =>
    [group.project?.slug, { ...group, experiments: [] }]));
  for (const { project: folder, experiments } of archiveExperimentProjects(primary, backup)) {
    const project = folder === 'Others' ? null : lookup(folder);
    const key = project?.slug;
    if (!rows.has(key)) rows.set(key, { project, artifacts: null, experiments: [] });
    for (const item of experiments) rows.get(key).experiments.push({ ...item, folder });
  }
  return [...rows.values()].sort((a, b) => !a.project ? 1 : !b.project ? -1 : a.project.title.localeCompare(b.project.title));
}

export function filterArchiveRows(rows, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.flatMap(row => {
    const label = row.project?.title ?? 'Others';
    const matches = text => words.every(word => text.includes(word));
    if (matches(label.toLowerCase())) return [row];
    const experiments = row.experiments.filter(({ folder, name, title }) =>
      matches(`${label} ${folder} ${name} ${title}`.toLowerCase()));
    return experiments.length ? [{ ...row, experiments }] : [];
  });
}

export function archiveCoverage(reading, authority, now = Date.now()) {
  if (!reading) return { label: 'Unknown', tone: 'neutral' };
  const { primary, backup } = reading;
  const comparison = backup.comparison;
  const telemetryExpired = now - Date.parse(reading.checkedAt) > (authority ? 5 : 90) * minutes;
  if (telemetryExpired) return { label: 'Stale', tone: 'warning' };
  if (!primary.reachable || !backup.reachable) return { label: 'Host unavailable', tone: 'warning' };
  if (backup.receiptError) return { label: 'Snapshot receipt unavailable', tone: 'warning' };
  if (comparison?.failedAt && (!comparison.checkedAt || Date.parse(comparison.failedAt) >= Date.parse(comparison.checkedAt))) {
    return { label: 'Comparison failed', tone: 'danger' };
  }
  if (!comparison?.checkedAt || !comparison.counts) return { label: 'Unknown', tone: 'neutral' };
  if (now - Date.parse(comparison.checkedAt) > 40 * minutes) return { label: 'Stale', tone: 'warning' };
  if (!backup.latest || comparison.snapshot !== backup.latest.id) return { label: 'No completed snapshot', tone: 'warning' };
  if (comparison.counts.changed || comparison.counts.removed) return { label: 'Changes detected', tone: 'warning' };
  return { label: 'Up to date', tone: 'good' };
}
