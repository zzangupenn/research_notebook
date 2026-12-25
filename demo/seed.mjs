import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NotebookStore, atomicWrite } from '../app/server/storage.mjs';
import { TodoStore } from '../app/server/todos.mjs';
import { ExperimentJournal } from '../app/server/experiment-journal.mjs';
import { journalDay } from '../app/experiment-journal.mjs';
import matter from '../app/server/markdown.mjs';
import { metrics } from './telemetry.mjs';

const projects = [
  ['Deep Space', 'Space', '#b8a2ff', 'Detecting exoplanets in noisy light curves.'],
  ['Ocean Dynamics', 'Ocean', '#53c7bc', 'Tracking tides, eddies and changing coastlines.'],
  ['Neural Fields', 'Field', '#78b4fa', 'Learning compact representations of scenes.'],
  ['Solar Energy', 'Solar', '#f2ba62', 'Estimating the yield of rooftop arrays.'],
  ['Materials', 'Matter', '#f48ca8', 'Connecting lattice structure with material properties.'],
];
const findings =
  'The fitted transit depth is 1.00%, consistent with a planet one tenth the radius of its star.';
const entry = String.raw`A small planet briefly blocks 1% of the light from a simulated star.

## Main findings

${findings}

![Transit profile](../attachments/transit.png)

**Figure 1.** The planet crosses the stellar disc between the two changes in flux. Each point is one synthetic measurement.

## From light to radius

For a uniform stellar disc, the fraction of light blocked by a planet is

$$
\delta = 1-\frac{F_{\min}}{F_0}
       = \left(\frac{R_p}{R_\star}\right)^2.
$$

A depth of $0.01$ gives $R_p/R_\star = 0.10$.

**Table 1.** Test conditions for target 04.

| Parameter | Value |
| --- | ---: |
| Samples | 440 |
| Observation window | 8 hours |
| Impact parameter | 0.32 |
| Noise standard deviation | 850 ppm |

## Appendix

The simulation uses a circular silhouette moving at constant speed. The stellar surface has uniform brightness and no spots.`;

const notes = [
  [
    0,
    'idea',
    'Detecting planets in unevenly sampled light curves',
    'Could a second observing window distinguish a planet from a gap in the data?',
    'Compare the same signal with and without gaps, then measure how often the recovered period changes.',
  ],
  [
    0,
    'paper',
    'Transit surveys with irregular cadence',
    'A simulated literature note on the trade-off between cadence and sky coverage.',
    'Use separate samples to tune the detection threshold and measure detection rates.',
  ],
  [
    0,
    'note',
    'What the baseline hides',
    'A drifting baseline can make a shallow eclipse look deeper than it is.',
    'Fit the baseline to observations outside the transit and inspect the residuals.',
  ],
  [
    0,
    'experiment',
    'A noise floor for faint stars',
    'Shorter exposures recover ingress more precisely, but add noise to each sample.',
    'Compare 3 exposure lengths at fixed total observing time.',
  ],
  [
    0,
    'idea',
    'A second look at grazing transits',
    'A V-shaped dip could be a grazing planet or a pair of eclipsing stars.',
    'Repeat the observation in two colors and compare the fitted depths.',
  ],
  [
    1,
    'experiment',
    'Following an eddy across the shelf',
    'The simulated eddy drifts east over 6 tidal cycles.',
    'Track a contour of constant sea level and compare it to drifting particles.',
  ],
  [
    1,
    'note',
    'A tide gauge near the inlet',
    'Water level lags the offshore signal by 40 minutes in the toy model.',
    'Estimate the lag independently at spring and neap tides.',
  ],
  [
    2,
    'idea',
    'Can fewer views recover sharp edges?',
    'A small set of oblique views may preserve edges better than evenly spaced cameras.',
    'Hold the image budget fixed and vary only the camera angles.',
  ],
  [
    2,
    'experiment',
    'Novel views of a glass sphere',
    'The reconstructed outline is stable, but reflections shift at grazing angles.',
    'Separate diffuse and specular errors before increasing model size.',
  ],
  [
    3,
    'experiment',
    'Shade patterns and daily solar yield',
    'Moving the panels one row apart reduces morning shading in the simulation.',
    'Report energy per roof area alongside yield per panel.',
  ],
  [
    3,
    'paper',
    'Tracking sunlight across tilted arrays',
    'A fictional reading note comparing fixed and tracking panels.',
    'Account for the energy cost of the tracking mechanism.',
  ],
  [
    4,
    'note',
    'Reading a stress–strain curve',
    'The first change in slope appears before the largest displacement.',
    'Repeat the fit over a shorter interval and record the uncertainty.',
  ],
  [
    4,
    'idea',
    'Which defects matter most?',
    'Changing one lattice site at a time isolates its effect on stiffness.',
    'Compare central and boundary sites under the same load.',
  ],
];

const topics = [
  'Transit depth',
  'Stellar noise',
  'Orbital period',
  'Limb darkening',
  'Binary stars',
  'Spectral lines',
  'Dust lanes',
  'Star clusters',
];
const variants = [
  'baseline fit',
  'phase alignment',
  'cadence sweep',
  'residual check',
  'sensitivity test',
  'window comparison',
  'signal recovery',
  'repeat observations',
];
const latest = [
  ['Transit depth from a single crossing', 'star', 'Compare with the review.'],
  ['Stellar noise across exposure lengths', 'none', 'Use the quiet reference stars.'],
  ['Orbital period with a missing night', 'minus', 'Check the second peak.'],
  ['Limb darkening at grazing angles', 'none', 'Compare with the uniform disc.'],
  ['Binary stars at low contrast', 'cross', 'Reject the blended pair.'],
  ['Spectral lines in the blue band', 'star', 'Best wavelength calibration.'],
  ['Dust lanes under uneven illumination', 'check', ''],
  ['Star clusters with a crowded core', 'minus', 'Try a smaller aperture.'],
];

function experiments(store, now) {
  const journal = new ExperimentJournal(store);
  let featured;
  // Unequal communities and repeat references make the link map easier to explore.
  const past = topics.map(() => []);
  const order = [0, 1, 0, 2, 0, 3, 0, 4, 1, 5, 0, 6, 0, 2, 1, 7, 0, 3, 1, 2, 4, 0, 5, 6];
  const total = 264;
  let minutes = 1440;
  const ages = Array.from({ length: total }, (_, age) => {
    if (age < 8) return 5 + age * 7;
    minutes += age % 11 === 2 ? 1800 : 34 + ((age * 31) % 326);
    return minutes;
  });
  for (let i = 0; i < total; i++) {
    const n = i + 1;
    const topic = i < total - 8 ? order[i % order.length] : total - n;
    const history = past[topic],
      round = history.length;
    const key = i >= total - 8 ? topic : -1;
    const title =
      latest[key]?.[0] ?? `${topics[topic]} · ${variants[round % 8]} for field ${1 + Math.floor(round / 8)}`;
    const stamp = now - ages[total - n] * 60000;
    const launched = new Date(Math.floor(stamp / 1000) * 1000);
    journal.now = () => launched;
    const receipt = journal.reserve(
      { project: 'deep-space', title, requestId: randomUUID() },
      { login: 'demo' },
    );
    const row = journal.status(receipt, { status: 'running', eventAt: launched.toISOString() });
    const linked = new Set();
    if (round) {
      for (const index of [0, round - 1, round >> 1, (round * 7 + 5) % round, (round * 11 + 3) % round])
        linked.add(history[index]);
      if (round % 5 === 0 || key >= 0) linked.add(n - 1);
    }
    history.push(n);
    if (key === 0) {
      featured = row;
      for (const name of ['transit.png', 'transit.mp4']) {
        atomicWrite(
          path.join(store.root, path.dirname(journal.reportPath(row)), 'attachments', name),
          fs.readFileSync(new URL('./media/' + name, import.meta.url)),
        );
      }
    }
    const ongoing = [1, 3].includes(key);
    const fraction =
      key === 0
        ? '440/440'
        : ongoing
          ? key === 1
            ? '86/120'
            : '37/60'
          : `${(topic + 2) * 12}/${(topic + 2) * 12}`;
    const body =
      key === 0
        ? `## Main findings\n\n${findings}\n\n![Flux during transit](attachments/transit.png)\n\n**Figure 1.** The model follows the average change in brightness across 440 synthetic samples.\n\n[Simulated transit](attachments/transit.mp4)\n\n**Figure 2.** The planet’s position and expected brightness over the same 8 hours.`
        : `## Observation\n\nThis synthetic run compares ${topics[topic].toLowerCase()} in field ${1 + Math.floor(round / 8)} with the reference sample.\n\n**Table 1.** Simulated measurements.\n\n| Measure | Value |\n|---|---:|\n| Exposures | ${(topic + 2) * 12} |\n| Signal-to-noise ratio | ${(11 + 3 * Math.sin(n)).toFixed(2)} |`;
    const links = [...linked].map((value) => 'Space_J' + value).join(', ');
    const report = `# ${title}\n\nComplete/total: ${fraction} · ${ongoing ? 'Running' : 'Complete'} · Synthetic survey\n\n${body}\n\n${links ? 'Related observations: ' + links : 'First observation in this series.'}\n`;
    const saved = journal.publish(row, report);
    if (!ongoing) {
      const complete = journal.status(receipt, {
        status: 'completed',
        eventAt: new Date(+launched + 120000).toISOString(),
        finalReportHash: saved.liveReportHash,
      });
      if (!complete.reportArchive) throw new Error('Demo archive incomplete');
      if (key === 0)
        journal.analysis(complete, {
          requestId: randomUUID(),
          expectedAnalysis: null,
          markdown:
            '## Analysis\n\nThe flat part of the dip fixes the radius ratio in this model. The duration alone cannot determine the orbital period. A second transit would let us test candidate periods.',
        });
    }
    if (key >= 0) {
      const marked = journal.star(journal.row(row.project, row.id), { mark: latest[key][1] });
      journal.save({ ...marked, comment: latest[key][2] });
    }
  }
  return featured.id;
}

export function seed(root) {
  if (fs.readdirSync(root).length) throw new Error('The demo needs an empty temporary directory.');
  const store = new NotebookStore(root);
  const slugs = projects.map(
    ([title, prefix, color, description]) => store.createProject(title, description, color, prefix).slug,
  );
  const now = Date.now();
  const day = (offset) => journalDay(new Date(now + offset * 86400000));
  function create(p, type, title, body, age = 0, pinned = false) {
    const note = store.create({ project: slugs[p], type, title, body, metadata: { pinned } }, 'Demo');
    const { data, content } = matter(note.raw);
    data.date = day(-age);
    if (type !== 'idea') data.status = 'published';
    atomicWrite(note.file, matter.stringify(content, data));
    store.lastScan = 0;
    return note.id;
  }
  notes.forEach(([p, type, title, summary, detail], i) =>
    create(p, type, title, summary + '\n\n## Next step\n\n' + detail, 1 + (i % 9)),
  );
  atomicWrite(
    path.join(store.projectRoot(slugs[0]), 'attachments/transit.png'),
    fs.readFileSync(new URL('./media/transit.png', import.meta.url)),
  );
  const note = create(0, 'experiment', 'Measuring a planet from a dip in starlight', entry, 0, true);
  const tasks = new TodoStore(store);
  const items = [
    'Check ingress timing for target 04',
    'Compare the two tide gauges',
    'Render 4 held-out views',
    'Review morning shade estimates',
    'Fit the elastic region',
    'Plot residuals for field 3',
    'Inspect the coastal transect',
    'Export the camera poses',
    'Check panel spacing',
    'Repeat the boundary test',
  ];
  items.forEach((title, i) =>
    tasks.create(
      { project: slugs[i % 5], title, deadline: day([0, 0, 1, 2, 3, 4, 6, 8, 10, 13][i]) },
      'Demo',
    ),
  );
  const report = experiments(store, now);
  metrics(root, store, now, slugs);
  return { note, report };
}
