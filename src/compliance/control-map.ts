/**
 * Maps review findings to the security standards auditors ask about:
 * CWE and the OWASP Top 10 (2021) for the weakness itself, then SOC 2 Trust
 * Services Criteria and ISO/IEC 27001:2022 Annex A controls for where it
 * matters in an audit.
 *
 * Findings carry a category and free-text title, not a CWE, so each one is
 * placed in a topic by its wording. The mapping is evidence for an auditor
 * to review, not a compliance verdict.
 */

export type Framework = 'soc2' | 'iso27001';

export type TopicId =
  | 'secrets'
  | 'integrity'
  | 'ssrf'
  | 'injection'
  | 'misconfiguration'
  | 'access'
  | 'crypto'
  | 'data_exposure'
  | 'logging'
  | 'input'
  | 'dependencies'
  | 'other_security'
  | 'testing';

export interface Topic {
  id: TopicId;
  label: string;
  cwe: string[];
  owasp: string | null;
  soc2: string[];
  iso27001: string[];
}

export const TOPICS: Record<TopicId, Topic> = {
  secrets: {
    id: 'secrets',
    label: 'Hard-coded secrets and credentials',
    cwe: ['CWE-798'],
    owasp: 'A07:2021 Identification and Authentication Failures',
    soc2: ['CC6.1'],
    iso27001: ['A.5.17', 'A.8.28'],
  },
  integrity: {
    id: 'integrity',
    label: 'Unsafe deserialization and unverified downloads',
    cwe: ['CWE-502', 'CWE-494'],
    owasp: 'A08:2021 Software and Data Integrity Failures',
    soc2: ['CC7.1'],
    iso27001: ['A.8.28'],
  },
  ssrf: {
    id: 'ssrf',
    label: 'Server-side request forgery',
    cwe: ['CWE-918'],
    owasp: 'A10:2021 Server-Side Request Forgery',
    soc2: ['CC6.6'],
    iso27001: ['A.8.28'],
  },
  injection: {
    id: 'injection',
    label: 'Injection (SQL, command, script)',
    cwe: ['CWE-89', 'CWE-78', 'CWE-79'],
    owasp: 'A03:2021 Injection',
    soc2: ['CC6.1', 'CC7.1'],
    iso27001: ['A.8.28'],
  },
  misconfiguration: {
    id: 'misconfiguration',
    label: 'Security misconfiguration (cloud, containers, network)',
    cwe: ['CWE-16', 'CWE-732'],
    owasp: 'A05:2021 Security Misconfiguration',
    soc2: ['CC6.6', 'CC7.1'],
    iso27001: ['A.8.9'],
  },
  access: {
    id: 'access',
    label: 'Authentication and access control',
    cwe: ['CWE-284', 'CWE-287', 'CWE-862'],
    owasp: 'A01:2021 Broken Access Control',
    soc2: ['CC6.1', 'CC6.3'],
    iso27001: ['A.8.3', 'A.8.5'],
  },
  crypto: {
    id: 'crypto',
    label: 'Cryptography and encryption',
    cwe: ['CWE-327', 'CWE-295', 'CWE-311'],
    owasp: 'A02:2021 Cryptographic Failures',
    soc2: ['CC6.1', 'CC6.7'],
    iso27001: ['A.8.24'],
  },
  data_exposure: {
    id: 'data_exposure',
    label: 'Sensitive data exposure',
    cwe: ['CWE-200', 'CWE-532'],
    owasp: 'A01:2021 Broken Access Control',
    soc2: ['CC6.7'],
    iso27001: ['A.8.12'],
  },
  logging: {
    id: 'logging',
    label: 'Logging, monitoring and error handling',
    cwe: ['CWE-778', 'CWE-390'],
    owasp: 'A09:2021 Security Logging and Monitoring Failures',
    soc2: ['CC7.2'],
    iso27001: ['A.8.15', 'A.8.16'],
  },
  input: {
    id: 'input',
    label: 'Input validation and path handling',
    cwe: ['CWE-20', 'CWE-22', 'CWE-601'],
    owasp: 'A03:2021 Injection',
    soc2: ['CC7.1'],
    iso27001: ['A.8.28'],
  },
  dependencies: {
    id: 'dependencies',
    label: 'Vulnerable dependencies',
    cwe: ['CWE-1104'],
    owasp: 'A06:2021 Vulnerable and Outdated Components',
    soc2: ['CC7.1'],
    iso27001: ['A.8.8'],
  },
  other_security: {
    id: 'other_security',
    label: 'Other security weaknesses',
    cwe: ['CWE-693'],
    owasp: 'A04:2021 Insecure Design',
    soc2: ['CC7.1'],
    iso27001: ['A.8.25', 'A.8.27'],
  },
  testing: {
    id: 'testing',
    label: 'Missing or weak tests',
    cwe: [],
    owasp: null,
    soc2: ['CC8.1'],
    iso27001: ['A.8.29'],
  },
};

/** First match wins, so the more specific topics come first. */
const RULES: Array<[TopicId, RegExp]> = [
  ['secrets', /hard-?coded|\bsecrets?\b|credential|api[ _-]?key|private key|access key|(password|token)s? (in|written|stored|committed|exposed|leaked|baked)/i],
  ['dependencies', /vulnerable (dependenc|package|librar)|known vulnerabilit/i],
  ['integrity', /deserializ|pickle|binaryformatter|typenamehandling|yaml\.load|integrity|checksum|downloaded and run/i],
  ['ssrf', /\bssrf\b|server-side request forgery/i],
  ['injection', /inject|\bsql\b|\bxss\b|cross-site scripting|\beval\b|shell command|command execution/i],
  ['misconfiguration', /\bcors\b|0\.0\.0\.0|public(ly)? (read|access|bucket)|readable by anyone|reachable from the internet|open to the (whole )?internet|privileged|runs as root|not pinned|unpinned|metadata|hostpath|host network|node.s network|debug mode|security header|world-writable|writable by everyone|capabilit|misconfig/i],
  ['access', /authori[sz]|authenti|\blogin\b|logged in|permission|access control|anonymous|privilege|\bidor\b|role check|\bcsrf\b|every action/i],
  ['crypto', /\btls\b|\bssl\b|certificate|encrypt|crypto|cipher|\bmd5\b|\bsha-?1\b|plaintext|insecure random/i],
  ['data_exposure', /\bpii\b|personal data|sensitive data|\bleak|exposes|stack trace|information disclosure|logs? (the )?(password|token|secret|email)/i],
  ['logging', /\blog(ging|s|ged)?\b|audit trail|monitor|swallow|silently ignored/i],
  ['input', /validat|untrusted input|user input|request input|path traversal|open redirect|sanitiz|unchecked/i],
];

/**
 * The topic a finding belongs to, or null for a non-security finding
 * (correctness, performance, maintainability) that isn't a control item.
 */
export function topicFor(f: { category: string; title: string; description?: string; rootCause?: string }): TopicId | null {
  if (f.category === 'Testing') return 'testing';
  if (f.category !== 'Security') return null;
  const text = `${f.title} ${f.description ?? ''} ${f.rootCause ?? ''}`;
  for (const [topic, re] of RULES) if (re.test(text)) return topic;
  return 'other_security';
}

export interface Control {
  id: string;
  title: string;
  /** What the control asks for, in one line. */
  description: string;
  /** Process evidence this control draws on, beyond topic findings. */
  process: Array<'change_review' | 'vulnerability_checks' | 'security_testing'>;
}

export const CONTROLS: Record<Framework, Control[]> = {
  soc2: [
    {
      id: 'CC8.1',
      title: 'Change management',
      description: 'Changes to software are designed, tested, reviewed and approved before they go into production.',
      process: ['change_review'],
    },
    {
      id: 'CC7.1',
      title: 'Vulnerability detection',
      description: 'Procedures detect configuration changes and newly found vulnerabilities.',
      process: ['vulnerability_checks'],
    },
    {
      id: 'CC6.1',
      title: 'Logical access security',
      description: 'Software, infrastructure and architecture protect information assets from unauthorized access.',
      process: [],
    },
    {
      id: 'CC6.3',
      title: 'Role-based access',
      description: 'Access is granted, changed and removed based on roles and least privilege.',
      process: [],
    },
    {
      id: 'CC6.6',
      title: 'Boundary protection',
      description: 'Systems are protected against threats from outside their boundaries.',
      process: [],
    },
    {
      id: 'CC6.7',
      title: 'Data transmission and disclosure',
      description: 'Information is protected while transmitted and is disclosed only to authorized parties.',
      process: [],
    },
    {
      id: 'CC7.2',
      title: 'Monitoring',
      description: 'System components are monitored for anomalies that indicate malicious acts or errors.',
      process: [],
    },
  ],
  iso27001: [
    {
      id: 'A.8.25',
      title: 'Secure development life cycle',
      description: 'Rules for the secure development of software are established and applied.',
      process: ['change_review'],
    },
    {
      id: 'A.8.32',
      title: 'Change management',
      description: 'Changes to information processing facilities and systems follow change management procedures.',
      process: ['change_review'],
    },
    {
      id: 'A.8.29',
      title: 'Security testing in development and acceptance',
      description: 'Security testing processes are defined and carried out in the development life cycle.',
      process: ['security_testing'],
    },
    {
      id: 'A.8.28',
      title: 'Secure coding',
      description: 'Secure coding principles are applied to software development.',
      process: [],
    },
    {
      id: 'A.8.8',
      title: 'Management of technical vulnerabilities',
      description: 'Information about technical vulnerabilities is obtained, exposure evaluated and measures taken.',
      process: ['vulnerability_checks'],
    },
    {
      id: 'A.8.9',
      title: 'Configuration management',
      description: 'Configurations, including security configurations, of hardware, software, services and networks are managed.',
      process: [],
    },
    {
      id: 'A.5.17',
      title: 'Authentication information',
      description: 'Allocation and management of authentication information (passwords, keys, tokens) is controlled.',
      process: [],
    },
    {
      id: 'A.8.3',
      title: 'Information access restriction',
      description: 'Access to information and assets is restricted in line with the access control policy.',
      process: [],
    },
    {
      id: 'A.8.5',
      title: 'Secure authentication',
      description: 'Secure authentication technologies and procedures are implemented.',
      process: [],
    },
    {
      id: 'A.8.24',
      title: 'Use of cryptography',
      description: 'Rules for the effective use of cryptography, including key management, are defined and implemented.',
      process: [],
    },
    {
      id: 'A.8.12',
      title: 'Data leakage prevention',
      description: 'Data leakage prevention measures are applied to systems that process sensitive information.',
      process: [],
    },
    {
      id: 'A.8.15',
      title: 'Logging',
      description: 'Logs recording activities, exceptions, faults and other events are produced and protected.',
      process: [],
    },
    {
      id: 'A.8.16',
      title: 'Monitoring activities',
      description: 'Networks, systems and applications are monitored for anomalous behaviour.',
      process: [],
    },
    {
      id: 'A.8.27',
      title: 'Secure system architecture and engineering principles',
      description: 'Principles for engineering secure systems are established and applied.',
      process: [],
    },
  ],
};

/** The topics whose findings count toward a control. */
export function topicsForControl(framework: Framework, controlId: string): TopicId[] {
  return (Object.values(TOPICS) as Topic[])
    .filter((t) => (framework === 'soc2' ? t.soc2 : t.iso27001).includes(controlId))
    .map((t) => t.id);
}
