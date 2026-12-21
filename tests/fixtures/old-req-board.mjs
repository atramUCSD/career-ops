// A local-parser fixture board that dates a posting by when its req was opened.
// Used by tests/scan-ignore-posted-date.test.mjs; no network.
console.log(JSON.stringify([
  { title: 'Web Application Developer', url: 'https://careers.example.com/jobs/1', company: 'Old Req Co', location: 'Palo Alto, CA', postedAt: Date.UTC(2024, 2, 5) },
]));
