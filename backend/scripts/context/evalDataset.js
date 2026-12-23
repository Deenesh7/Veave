// Labelled edit requests: [template, set, kind, request, groups, most]. Every group needs one of its files among the editable files;
// `most` is the largest number of editable files that is still a targeted edit. set: 'seen' = used while the rules were written, 'new' = not.
const p = (name) => `src/pages/${name}.jsx`;
const c = (name) => `src/components/${name}.jsx`;
const SITE = 'src/data/site.js';
const B = 'business-corporate-001'; const S = 'studio-editorial-001'; const A = 'saas-modern-001'; const F = 'portfolio-minimal-001';
module.exports = [
  [B, 'seen', 'simple', 'make the hero heading bigger on the home page', [[p('Home')]], 4],
  [B, 'seen', 'simple', 'change the contact form submit button to green', [[p('Contact')]], 4],
  [B, 'seen', 'simple', 'make the footer background darker', [[c('Footer')]], 4],
  [B, 'seen', 'menu', 'add a Careers link to the navigation menu', [[c('Navbar')], [SITE]], 4],
  [B, 'seen', 'bug', 'the mobile menu does not close after I click a link, fix it', [[c('Navbar')]], 4],
  [B, 'seen', 'responsive', 'services page cards overflow on mobile, fix it', [[p('Services')]], 4],
  [B, 'seen', 'site', 'change the phone number everywhere on the site', [[SITE], [p('Contact')]], 40],
  [B, 'seen', 'cross-page', 'use the same heading style on the about and services pages', [[p('About')], [p('Services')]], 5],
  [B, 'seen', 'ambiguous', 'make it look better', [[p('Home')]], 4],
  [B, 'seen', 'tamil-english', 'home page la hero title konjam perusa pannu', [[p('Home')]], 4],
  [B, 'seen', 'tamil-english', 'footer color ah dark ah maathu', [[c('Footer')]], 4],
  [B, 'seen', 'tamil-english', 'contact page la form button ah green ah maathunga', [[p('Contact')]], 4],
  [B, 'seen', 'tamil-english', 'menu la Careers nu oru link add pannu', [[c('Navbar')], [SITE]], 4],

  [S, 'new', 'menu', 'rename Studio to Our Studio in the menu', [[c('Navbar')], [SITE]], 5],
  [S, 'new', 'menu', 'make the navbar sticky with a white background', [[c('Navbar')]], 4],
  [S, 'new', 'simple', 'make the header black', [[c('Navbar')]], 4],
  [S, 'new', 'simple', 'increase the spacing between project cards on the projects page', [[p('Projects')]], 4],
  [S, 'new', 'cross-page', 'put the same background on the studio, projects and contact pages', [[p('Studio')], [p('Projects')], [p('Contact')]], 6],
  [S, 'new', 'cross-page', 'copy the intro from the studio page to the home page', [[p('Studio')], [p('Home')]], 5],
  [S, 'new', 'data', 'change the footer links order', [[c('Footer')], [SITE]], 5],
  [S, 'new', 'bug', 'footer links are not clickable, please fix', [[c('Footer')]], 5],
  [S, 'new', 'responsive', 'the contact page form is cut off on phones', [[p('Contact')]], 4],
  [S, 'new', 'section', 'add a testimonials section to the studio page', [[p('Studio')]], 4],
  [S, 'new', 'new-page', 'create a new Careers page', [['src/App.jsx']], 40],
  [S, 'new', 'tamil-english', 'studio page la oru testimonials section add pannunga', [[p('Studio')]], 4],
  [S, 'new', 'tamil-english', 'navbar background white ah maathu', [[c('Navbar')]], 4],
  [S, 'new', 'tamil-english', 'projects page la card spacing konjam jaasthi pannu', [[p('Projects')]], 4],
  [A, 'new', 'simple', 'make the contact page heading blue', [[p('Contact')]], 4],
  [A, 'new', 'menu', 'remove Contact from the navigation', [[c('Navbar')], [SITE]], 5],
  [A, 'new', 'section', 'add a customer logos strip to the home page', [[p('Home')]], 4],
  [A, 'new', 'redesign', 'redesign the whole website with a modern look', [[p('Home')], [p('Contact')]], 40],
  [A, 'new', 'typo', 'chnage the footr colour to navy', [[c('Footer')]], 4],
  [A, 'new', 'bug', 'the hamburger icon does nothing on mobile', [[c('Navbar')]], 4],
  [A, 'new', 'tamil-english', 'footer la copyright text ah maathunga', [[c('Footer')]], 4],
  [F, 'new', 'simple', 'make the contact form wider', [[p('Contact')]], 4],
  [F, 'new', 'menu', 'the menu text is too small, make it bigger', [[c('Navbar')]], 4],
  [F, 'new', 'cross-page', 'use the same button colour on the home page and the contact page', [[p('Home')], [p('Contact')]], 5],
  [F, 'new', 'simple', 'build a better hero on the home page', [[p('Home')]], 4],
  [F, 'new', 'simple', 'change the footer tagline', [[c('Footer')], [SITE]], 5],
  [F, 'new', 'tamil-english', 'home page um contact page um rendulayum button color green ah maathu', [[p('Home')], [p('Contact')]], 5]
];
