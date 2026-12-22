// A local-parser fixture board: one opening LinkedIn lists under two ids with two
// cities, the employer's own posting of that title in a third city, and two openings on the employer's own site that share a title.
// Used by tests/scan-dedup-board-copies.test.mjs; no network.
console.log(JSON.stringify([
  { title: 'Product Designer, Wireless Networking', url: 'https://www.linkedin.com/jobs/view/4503347283', company: 'Cisco', location: 'San Jose, CA' },
  { title: 'Product Designer, Wireless Networking', url: 'https://www.linkedin.com/jobs/view/4503335773', company: 'Cisco', location: 'San Francisco, CA' },
  { title: 'Product Designer, Wireless Networking', url: 'https://careers.example.com/jobs/9', company: 'Cisco', location: 'Austin, TX' },
  { title: 'Product Designer, Platform', url: 'https://careers.example.com/jobs/1', company: 'Acme', location: 'San Jose, CA' },
  { title: 'Product Designer, Platform', url: 'https://careers.example.com/jobs/2', company: 'Acme', location: 'San Francisco, CA' },
]));
