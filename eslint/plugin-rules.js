const time =
  'Use wall.now() in jobs and scene.now or scene.t in drawings, so that tests can choose the time.';
const chance = 'Use random(seed), hash() or noise(), so that the same moment always gives the same picture.';

const globalNames = {
  fetch: 'Use wall.fetch, which caches, waits its turn and keeps to the hosts in "network".',
  setInterval: 'Use wall.job(), which stops with the plugin and backs off after a failure.',
  setTimeout: 'Use wall.job() and refresh(), or an awaited pause that listens to the job signal.',
  console: 'Use wall.log.',
  process: 'Use wall.config for settings and wall.storage for things to remember.',
};

const properties = [
  ['Date', 'now', time],
  ['performance', 'now', time],
  ['Temporal', 'Now', time],
  ['Math', 'random', chance],
];

export default {
  'no-restricted-globals': [
    'error',
    ...Object.entries(globalNames).map(([name, message]) => ({ name, message })),
  ],
  'no-restricted-properties': [
    'error',
    ...properties.map(([object, property, message]) => ({ object, property, message })),
  ],
  'no-restricted-syntax': [
    'error',
    { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: time },
    { selector: "CallExpression[callee.name='Date']", message: time },
  ],
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          group: ['../*'],
          message: 'A plugin uses only its own folder, so that it can be copied elsewhere.',
        },
        { group: ['@flightdeck/*', '!@flightdeck/sdk'], message: 'A plugin uses only @flightdeck/sdk.' },
      ],
    },
  ],
};
