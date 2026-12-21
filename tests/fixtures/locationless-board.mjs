// A local-parser fixture board that publishes no location, the shape a sitemap
// gives. Used by tests/workplace-policy-unknown-location.test.mjs; no network.
console.log(JSON.stringify([
  { title: 'Platform Developer', url: 'https://careers.example.com/jobs/1/platform-developer', company: 'Fixture Now', location: '' },
  { title: 'Portal Developer', url: 'https://careers.example.com/jobs/2/portal-developer', company: 'Fixture Now', location: 'Austin, TX' },
]));
