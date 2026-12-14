/** Breadcrumb labels for the top bar. Raw record ids stay out of the chrome. */

export const SECTION_LABELS = {
  dashboard: 'Dashboard',
  bids: 'Bids',
  discovered: 'Discovered',
  estimates: 'Estimates',
  'cost-intel': 'Cost Intel',
  documents: 'Documents',
  proposals: 'Proposals',
  contracts: 'Contracts',
  applications: 'Pay applications',
  crm: 'CRM',
  analytics: 'Analytics',
  'win-loss': 'Win / Loss',
  settings: 'Settings',
  new: 'New',
  import: 'Import',
  print: 'Print',
};

const DETAIL_LABEL = {
  estimates: 'Estimate',
  proposals: 'Proposal',
  contracts: 'Contract',
  crm: 'Contact',
  applications: 'Pay application',
  bids: 'Bid',
  documents: 'Document',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function crumbLabel(segment, previous = '') {
  if (SECTION_LABELS[segment]) return SECTION_LABELS[segment];
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch {
    text = segment;
  }
  if (UUID_RE.test(text) || text.length > 48) {
    return DETAIL_LABEL[previous] ?? 'Details';
  }
  return text;
}

export function crumbsFromPath(pathname) {
  const segments = String(pathname ?? '').split('/').filter(Boolean);
  let path = '';
  return segments.map((segment, index) => {
    path += `/${segment}`;
    const isLast = index === segments.length - 1;
    return {
      label: crumbLabel(segment, index > 0 ? segments[index - 1] : ''),
      href: isLast ? undefined : path,
    };
  });
}
